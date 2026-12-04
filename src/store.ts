// ================= 数据存储层 =================
// 负责从 vault 读取 md 文件 -> 解析成 memos
// 追加新 memo、删除、编辑、置顶/收藏

import { App, TFile, normalizePath } from "obsidian";
import { Memo, MemoriaSettings, PIN_TAG, STAR_TAG } from "./types";
import {
  parseFile,
  stripMemoTags,
  renderMemo,
  fmtDate,
  fmtTime,
  fmtWeekday,
} from "./parser";
import { t } from "./i18n";

export class MemoStore {
  private memos: Memo[] = [];
  private listeners: Array<() => void> = [];
  /** v2.4.3（issue #19）：并发扫描去重。
   *  旧实现用 `loading` 布尔量，第二个调用者会**立刻** resolve，
   *  拿到的是尚未填充的旧数据；视图和插件入口在启动时各调一次 reloadAll 时
   *  就会出现"视图先画了个空列表，之后再被 emit 补画一次"的双重渲染。
   *  现在共享同一个 Promise：所有等待者都在真正扫描完成后继续。 */
  private loadTask: Promise<void> | null = null;
  /** 是否至少完成过一次完整扫描（视图据此决定"直接画缓存"还是"等扫描"） */
  private loadedOnce = false;
  /** v2.4.8: 那次扫描是否发生在"布局已就绪、库索引完整"之后。
   *  视图为了首屏和页面同时出现，会在工作区恢复期间就发起一次扫描；
   *  那次结果只能算临时数据，必须由布局就绪后的扫描来盖棺定论。 */
  private loadedAfterLayout = false;
  /** 正在进行的扫描期间被写入/删除的文件路径（null = 当前没有扫描在跑） */
  private touchedDuringScan: Set<string> | null = null;
  /** v2.4.9: 首屏缓存 —— 把上次会话的解析结果写进 localStorage，
   *  下次打开时同步读出来直接画，做到"页面和内容同时出现"。 */
  private cacheTimer: number | null = null;
  /** v1.1.15 初版：每个文件一条 Promise 链（prev.then 套 prev.then...）保证串行。
   *  v1.4.11 改版：改为 running/pending flag，避免长期频繁写入时 Promise 链无限累积
   *    造成内存泄漏 + 每次新 reloadFile 要等前面全部 N 次做完。
   *    新策略：同一文件正在跑就标记 pending=true，当前这次跑完再跑一次（合并掉中间所有），
   *    任何时刻同一文件最多有 2 次待办（正在跑 + 最多 1 次待跑）。 */
  private reloadLocks = new Map<string, { running: boolean; pending: boolean }>();

  constructor(private app: App, private settings: MemoriaSettings) {}

  /** 订阅数据变更 */
  onChange(cb: () => void): () => void {
    this.listeners.push(cb);
    return () => {
      this.listeners = this.listeners.filter((x) => x !== cb);
    };
  }

  private emit(): void {
    for (const l of this.listeners) l();
    this.scheduleCacheWrite();
  }

  /** v1.4.11: 仅触发监听器重渲染，不改动 memos 数据。
   *   用于设置项变更后刷 UI（替代原来误调的 reloadAll）。 */
  notifyChange(): void {
    this.emit();
  }

  getAll(): Memo[] {
    return this.memos;
  }

  /** v2.4.9: localStorage 不可用（headless / 隐私模式）时返回 null，调用方直接放弃缓存 */
  private storage(): Storage | null {
    try {
      if (typeof window === "undefined" || !window.localStorage) return null;
      return window.localStorage;
    } catch {
      return null;
    }
  }

  private cacheKey(): string {
    const folder = normalizePath(this.settings.folder);
    return `memoria.firstPaint.v2:${this.app.vault.getName()}:${folder}`;
  }

  /**
   * v2.4.9: 用上次会话的解析结果把首屏撑起来。
   *
   * 这是**同步**的（localStorage.getItem + JSON.parse），所以能在 onOpen 里、
   * Obsidian 第一次绘制之前就把笔记画上去 —— 这是"页面与内容同时出现"唯一可行的做法：
   * 文件读取是异步的，等它就必然先出现空白页面。
   *
   * 注意：这不代表数据已经加载（isLoaded 仍为 false），布局就绪后必定被权威扫描覆盖。
   */
  hydrateFromCache(): boolean {
    const ls = this.storage();
    if (!ls) return false;
    try {
      const raw = ls.getItem(this.cacheKey());
      if (!raw) return false;
      const data = JSON.parse(raw) as { v?: unknown; memos?: unknown };
      if (!data || data.v !== 2 || !Array.isArray(data.memos)) return false;
      const revived: Memo[] = [];
      for (const row of data.memos as unknown[]) {
        if (!Array.isArray(row) || row.length < 6) continue;
        const [file, date, time, content, r0, r1] = row as [
          string, string, string, string, number, number,
        ];
        if (
          typeof file !== "string" || typeof date !== "string" ||
          typeof time !== "string" || typeof content !== "string" ||
          !Number.isFinite(r0) || !Number.isFinite(r1)
        ) continue;
        const datetime = new Date(`${date}T${time}:00`);
        if (isNaN(datetime.getTime())) continue;
        revived.push({
          file, date, time, content,
          datetime,
          tags: Array.isArray(row[6]) ? (row[6] as string[]) : [],
          hasImage: row[7] === true,
          hasLink: row[8] === true,
          isPinned: row[9] === true,
          isStarred: row[10] === true,
          hasOpenTask: row[11] === true,
          hasClosedTask: row[12] === true,
          range: [r0, r1],
        });
      }
      if (!revived.length) return false;
      this.sortMemos(revived);
      this.memos = revived;
      return true;
    } catch {
      return false;
    }
  }

  /** 变更后防抖写缓存；headless 环境（无 localStorage）直接跳过，不碰定时器 */
  private scheduleCacheWrite(): void {
    const ls = this.storage();
    if (!ls) return;
    if (this.cacheTimer !== null) window.clearTimeout(this.cacheTimer);
    this.cacheTimer = window.setTimeout(() => {
      this.cacheTimer = null;
      this.writeCache();
    }, 2000);
  }

  private writeCache(): void {
    const ls = this.storage();
    if (!ls) return;
    try {
      const rows = this.memos.map((m) => [
        m.file, m.date, m.time, m.content,
        m.range[0], m.range[1],
        m.tags, m.hasImage, m.hasLink,
        m.isPinned, m.isStarred, m.hasOpenTask, m.hasClosedTask,
      ]);
      const payload = JSON.stringify({ v: 2, memos: rows });
      // 超过 1MB 就别塞了：localStorage 一般 5MB，塞爆会连累整个 Obsidian
      if (payload.length > 1_000_000) return;
      ls.setItem(this.cacheKey(), payload);
    } catch {
      /* 配额满 / 被禁用：静默放弃，下次启动走正常扫描 */
    }
  }

  /** 是否已完成过至少一次完整扫描（可能是布局就绪前的临时扫描） */
  get isLoaded(): boolean {
    return this.loadedOnce;
  }

  /** v2.4.8: 数据是否可信 —— 必须在布局就绪后扫过一次。
   *  2.4.5~2.4.7 的 bug：布局就绪前那次扫描如果拿到的文件列表是空的/不全的，
   *  也把 loadedOnce 置了 true，于是 onLayoutReady 的重扫被跳过，笔记永远读不出来。 */
  get isStable(): boolean {
    return this.loadedOnce && this.loadedAfterLayout;
  }

  /** 当前笔记文件夹里的 md 文件数（给"没找到笔记"的提示用） */
  countFilesInFolder(): number {
    return this.collectFiles().length;
  }

  /** 扫描 folder 下的所有 md 文件，重建 memo 列表
   *  v1.4.11: 改为并行读取（之前 for await 串行，5 个年份文件要等 200-400ms）
   *    并行后大致压到 50-80ms。parseFile 是纯 CPU，不用担心顺序问题。
   *  v2.4.3: 并发调用共享同一次扫描（见 loadTask 注释）。 */
  async reloadAll(): Promise<void> {
    if (this.loadTask) return this.loadTask;
    const task = this.scanAll();
    this.loadTask = task.finally(() => {
      this.loadTask = null;
    });
    return this.loadTask;
  }

  private async scanAll(): Promise<void> {
    // 一次取全量 md，再筛出笔记文件夹内的 —— 避免多调一次 getMarkdownFiles（大库上是 O(n) 遍历）
    const markdown = this.app.vault.getMarkdownFiles();
    const files = markdown.filter((f) => this.isInFolder(f));
    // v2.4.4（issue #19 后续）：扫描期间用户可能已经写入新笔记（首屏在视图层已
    //   提前可用，输入框一出现就能发送）。旧实现扫描结束时无条件 `memos = result`，
    //   会把扫描期间写进去的笔记整条覆盖掉 —— 表现为"发了但列表里没有"。
    //   这里记录被打过的文件路径，收尾时以内存中的最新解析为准。
    const touched = new Set<string>();
    this.touchedDuringScan = touched;
    let parsed: Array<{ path: string; memos: Memo[] }>;
    try {
      parsed = await Promise.all(
        files.map(async (f) => ({
          path: f.path,
          memos: parseFile(f.path, await this.app.vault.read(f)),
        }))
      );
    } finally {
      this.touchedDuringScan = null;
    }
    const result: Memo[] = [];
    for (const entry of parsed) {
      if (touched.has(entry.path)) continue;
      result.push(...entry.memos);
    }
    if (touched.size) {
      // 扫描期间被改过的文件：用 reloadFile 已经落库的最新结果补回来
      for (const memo of this.memos) {
        if (touched.has(memo.file)) result.push(memo);
      }
    }
    this.sortMemos(result);
    this.memos = result;
    // v2.4.8: 扫到 0 个文件、但库里明明有 md —— 说明这次扫描撞上了索引未就绪的窗口，
    //   不能算"已加载"，留给 onLayoutReady 时的扫描补上。
    this.loadedOnce = files.length > 0 || markdown.length === 0;
    this.loadedAfterLayout =
      this.loadedOnce && this.app.workspace?.layoutReady === true;
    this.emit();
  }

  /** 文件内容变化时重载单个文件
   *  v1.4.11: running/pending flag 策略（见类顶部注释），取代原来的 Promise 链。
   *    同一文件任意时刻最多执行 2 次：正在跑 + 最多 1 次 pending。
   *    好处：
   *      1. 不会无限累积 Promise 引用（内存泄漏）
   *      2. addMemo 主动 reload + vault.modify 事件 reload 两次会被合并为 1 次
   *      3. 用户连发多条时尾部 reload 不需要排队等前面所有做完 */
  async reloadFile(file: TFile): Promise<void> {
    if (!this.isInFolder(file)) return;
    this.touchedDuringScan?.add(file.path);
    const key = file.path;
    const existing = this.reloadLocks.get(key);
    if (existing && existing.running) {
      // 已有任务在跑，标记待跑一次即可（多次调用合并为 1 次）
      existing.pending = true;
      return;
    }
    const state = { running: true, pending: false };
    this.reloadLocks.set(key, state);
    try {
      // 只要有人在我跑的过程中标 pending，就再跑一次
      do {
        state.pending = false;
        // 文件可能在排队期间被删了，重读前再取一次
        const current = this.app.vault.getAbstractFileByPath(key);
        if (!(current instanceof TFile) || !this.isInFolder(current)) break;
        const raw = await this.app.vault.read(current);
        const fresh = parseFile(current.path, raw);
        this.memos = this.memos.filter((m) => m.file !== current.path);
        this.memos.push(...fresh);
        this.sortMemos(this.memos);
        this.emit();
      } while (state.pending);
    } finally {
      this.reloadLocks.delete(key);
    }
  }

  /** 指定文件从 memo 列表中移除 */
  removeFile(path: string): void {
    this.touchedDuringScan?.add(path);
    const before = this.memos.length;
    this.memos = this.memos.filter((m) => m.file !== path);
    if (this.memos.length !== before) this.emit();
  }

  /**
   * 排序：
   *   1) 置顶的永远在最前
   *   2) 其他按 datetime 降序
   *   3) 同分钟按文件行号倒序（更晚追加的在前）
   */
  private sortMemos(arr: Memo[]): void {
    arr.sort((a, b) => {
      if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
      const dt = b.datetime.getTime() - a.datetime.getTime();
      if (dt !== 0) return dt;
      if (a.file !== b.file) return a.file < b.file ? 1 : -1;
      return b.range[0] - a.range[0];
    });
  }

  private collectFiles(): TFile[] {
    return this.app.vault.getMarkdownFiles().filter((f) => this.isInFolder(f));
  }

  isInFolder(file: TFile): boolean {
    // Attachments share the memo directory but must never be read as text.
    if (file.extension.toLowerCase() !== "md") return false;
    const folder = normalizePath(this.settings.folder);
    // v1.1.9: _trash.md 等"_"前缀文件不算入正常笔记扫描范围
    if (file.name.startsWith("_")) return false;
    return file.path.startsWith(`${folder}/`);
  }

  /** 创建一条新 memo */
  async addMemo(content: string, when: Date = new Date()): Promise<void> {
    content = content.trim();
    if (!content) return;

    const year = when.getFullYear().toString();
    const dateStr = fmtDate(when);
    const timeStr = fmtTime(when);
    const weekday = fmtWeekday(when);

    const folder = normalizePath(this.settings.folder);
    await this.ensureFolder(folder);
    const filePath = `${folder}/${year}.md`;

    const file = this.app.vault.getAbstractFileByPath(filePath) as TFile | null;
    if (!file) {
      const initial = `# ${year}\n\n## ${dateStr} ${weekday}\n\n${renderMemo(
        timeStr,
        content
      )}\n\n`;
      await this.app.vault.create(filePath, initial);
    } else {
      const raw = await this.app.vault.read(file);
      const next = this.insertMemoIntoYear(
        raw,
        year,
        dateStr,
        weekday,
        timeStr,
        content
      );
      await this.app.vault.modify(file, next);
    }
    const f = this.app.vault.getAbstractFileByPath(filePath);
    if (f instanceof TFile) await this.reloadFile(f);
  }

  /** Reparse before editing: timestamp, date and content must still match. */
  async editMemo(memo: Memo, newContent: string): Promise<void> {
    newContent = newContent.trim();
    if (!newContent) return;
    const file = this.app.vault.getAbstractFileByPath(memo.file) as TFile | null;
    if (!file) throw new Error(t("error.originNotFound"));
    const raw = await this.app.vault.read(file);
    const lines = raw.split(/\r?\n/);
    const [s, e] = this.locateMemo(memo, raw).range;

    const rendered = renderMemo(memo.time, newContent).split("\n");
    lines.splice(s, e - s + 1, ...rendered);
    await this.app.vault.modify(file, lines.join("\n"));
    await this.reloadFile(file);
  }

  /** A matching timestamp alone is not enough when another same-minute note moved. */
  private locateMemo(memo: Memo, raw: string): Memo {
    const candidates = parseFile(memo.file, raw).filter((current) =>
      current.date === memo.date && current.time === memo.time && current.content === memo.content
    );
    if (!candidates.length) throw new Error(t("error.fileChanged"));
    candidates.sort((a, b) =>
      Math.abs(a.range[0] - memo.range[0]) - Math.abs(b.range[0] - memo.range[0]) ||
      a.range[0] - b.range[0]
    );
    return candidates[0];
  }

  /** v1.6.0: 修改一条已存在 memo 的时间（年/月/日/时/分），可同时修改正文。
   *   实现策略：在源位置删除原 memo 块 + 在新时间位置插入新内容。
   *
   *   边界处理：
   *     1. 同年改日期或时间 → 同一文件内"块搬家"：先 splice 删旧位置，
   *        再调 insertMemoIntoYear 重新插入到目标日期块下。
   *     2. 跨年改 → 旧文件删块 + 目标年份文件 addMemo（必要时新建文件）。
   *     3. 旧位置删除后如果该日期下没别的 memo 了，会触发孤儿日期标题清理。
   *     4. 旧年份文件如果删空了**保留**（只剩 # YYYY 头），不主动删文件。
   *     5. 不写入回收站（这是搬移不是删除，避免污染 _trash.md）。
   *     6. 不做时间冲突检查 —— 同时间多条 memo 是合法状态（用户连发速记时常见）。
   *
   *   定位策略与 editMemo 一致：重新解析并校验日期、时间及原内容。 */
  async editMemoDateTime(
    memo: Memo,
    newDateTime: Date,
    newContent?: string
  ): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(memo.file) as TFile | null;
    if (!file) {
      throw new Error(t("error.originNotFound"));
    }

    // 内容：默认用原内容，调用方可传新内容（例如编辑模式下用户同时改了时间和正文）
    const content = (newContent ?? memo.content).trim();
    if (!content) {
      throw new Error(t("error.emptyContent"));
    }

    // ---- 计算目标参数 ----
    const newYear = newDateTime.getFullYear().toString();
    const newDate = fmtDate(newDateTime);
    const newTime = fmtTime(newDateTime);
    const newWeekday = fmtWeekday(newDateTime);

    // 如果年/日/时/分都没变，且内容也没变 → 什么都不做
    if (
      newDate === memo.date &&
      newTime === memo.time &&
      content === memo.content
    ) {
      return;
    }

    // 如果只是时间和内容变了但年/日没变（同一文件、同一日期块） → 走 editMemo + 时间替换的捷径太复杂，
    // 这里统一走"删除 + 重插"，对所有情况一视同仁，逻辑更可预测。

    // ---- Step 1: 在原文件里精确定位并删除旧块 ----
    const oldRaw = await this.app.vault.read(file);
    const oldLines = oldRaw.split(/\r?\n/);

    const [s, e] = this.locateMemo(memo, oldRaw).range;

    oldLines.splice(s, e - s + 1);
    this.removeOrphanDateHeaders(oldLines);

    // 压缩连续空行（与 deleteMemo 一致）
    const cleaned: string[] = [];
    let blank = 0;
    for (const ln of oldLines) {
      if (ln.trim() === "") {
        blank++;
        if (blank <= 2) cleaned.push(ln);
      } else {
        blank = 0;
        cleaned.push(ln);
      }
    }

    // ---- Step 2: 把新内容插入到目标位置 ----
    const folder = normalizePath(this.settings.folder);
    await this.ensureFolder(folder);
    const newFilePath = `${folder}/${newYear}.md`;

    // Same-file moves are assembled in memory and written once.
    const sameFile = newFilePath === file.path;

    if (sameFile) {
      const next = this.insertMemoIntoYear(
        cleaned.join("\n"),
        newYear,
        newDate,
        newWeekday,
        newTime,
        content
      );
      if (await this.app.vault.read(file) !== oldRaw) throw new Error(t("error.fileChanged"));
      await this.app.vault.modify(file, next);
      await this.reloadFile(file);
    } else {
      // 跨年：目标文件可能不存在，需要复用 addMemo 的"创建文件 or 插入"逻辑
      const target = this.app.vault.getAbstractFileByPath(newFilePath) as
        | TFile
        | null;
      if (!target) {
        const initial =
          `# ${newYear}\n\n## ${newDate} ${newWeekday}\n\n` +
          `${renderMemo(newTime, content)}\n\n`;
        await this.app.vault.create(newFilePath, initial);
      } else {
        const targetRaw = await this.app.vault.read(target);
        const next = this.insertMemoIntoYear(
          targetRaw,
          newYear,
          newDate,
          newWeekday,
          newTime,
          content
        );
        await this.app.vault.modify(target, next);
      }
      // Preserve the source until the destination is successfully written. If
      // source cleanup fails, both copies remain instead of losing the note.
      if (await this.app.vault.read(file) !== oldRaw) throw new Error(t("error.fileChanged"));
      await this.app.vault.modify(file, cleaned.join("\n"));
      // 两个文件都要 reload（旧文件减少了一条，新文件多了一条）
      await this.reloadFile(file);
      const newFile = this.app.vault.getAbstractFileByPath(newFilePath) as
        | TFile
        | null;
      if (newFile) await this.reloadFile(newFile);
    }
  }


  /** 删除 memo（同时清理"孤儿"日期标题：某日下已无 memo 则把日期行也删掉）
   *
   *  v1.1.9: 如果 settings.useTrash 为 true，删除前会先把 memo 内容追加到
   *  `<folder>/_trash.md`，作为软删除。这个 _trash.md 就是普通 md 文件，
   *  用户可以随时打开查看、手动恢复、或清空。
   */
  async deleteMemo(memo: Memo): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(memo.file) as TFile | null;
    if (!file) throw new Error(t("error.originNotFound"));
    let raw = await this.app.vault.read(file);
    this.locateMemo(memo, raw);

    // v1.1.9: 先备份到回收站（失败不阻塞删除，只打 console）
    if (this.settings.useTrash) {
      try {
        await this.appendToTrash(memo);
      } catch (err) {
        console.error("[Memoria] 写入回收站失败（将继续执行删除）:", err);
      }
      raw = await this.app.vault.read(file);
    }

    const lines = raw.split(/\r?\n/);
    const [s, e] = this.locateMemo(memo, raw).range;
    lines.splice(s, e - s + 1);

    // 清理"孤儿"日期标题：若某个 `## yyyy-MM-dd ...` 下方直到下一个 ## 或 # 之前
    // 不再有任何 `- HH:MM` 开头的行，说明该日期组已空，把它删掉。
    this.removeOrphanDateHeaders(lines);

    // 压缩连续空行（最多保留 2 行空白，避免段落过疏）
    const cleaned: string[] = [];
    let blank = 0;
    for (const ln of lines) {
      if (ln.trim() === "") {
        blank++;
        if (blank <= 2) cleaned.push(ln);
      } else {
        blank = 0;
        cleaned.push(ln);
      }
    }
    await this.app.vault.modify(file, cleaned.join("\n"));
    await this.reloadFile(file);
  }

  /**
   * v1.1.9: 把一条 memo 追加到 `<folder>/_trash.md`。
   *
   * 格式：每条带来源注释 + 原时间 + 原内容，方便将来人肉恢复：
   *   ## 已删除 2026-05-04 01:30
   *   - 来源：Memoria/2026.md · 原时间 2026-04-25 12:43
   *     <原 memo 内容>
   *
   * 注意：_trash.md 没有 `# YYYY` 头、也不按日期分组，避免被 parseFile 误识别成正常 memo；
   *       也不放在 Memoria 文件夹之外，因为用户停用插件后依然能在同一文件夹里看到它。
   */
  private async appendToTrash(memo: Memo): Promise<void> {
    const folder = normalizePath(this.settings.folder);
    await this.ensureFolder(folder);
    const trashPath = `${folder}/_trash.md`;

    const now = new Date();
    const delStamp = `${fmtDate(now)} ${fmtTime(now)}`;
    // 内容前缀加 2 空格缩进，与 memo 渲染风格一致
    const indented = memo.content
      .split("\n")
      .map((l) => (l === "" ? "" : `  ${l}`))
      .join("\n");

    const block =
      `\n## 已删除 ${delStamp}\n\n` +
      `- 来源：\`${memo.file}\` · 原时间 ${memo.date} ${memo.time}\n` +
      `${indented}\n`;

    const existing = this.app.vault.getAbstractFileByPath(trashPath) as
      | TFile
      | null;
    if (!existing) {
      const header =
        `# Memoria 回收站\n\n` +
        `> 这里保存被删除的笔记。停用插件后依然可读，可手动恢复或清空。\n` +
        `> 该文件不会被 Memoria 主视图识别为普通笔记。\n`;
      await this.app.vault.create(trashPath, header + block);
    } else {
      const old = await this.app.vault.read(existing);
      // v1.4.3: 先拼接新块，再按上限裁剪最旧的条目（FIFO 滚动）。
      //   这样 _trash.md 不会随时间无限膨胀；上限由 settings.trashMaxItems 控制，
      //   0 表示不限制。
      const merged = old + block;
      const trimmed = this.trimTrashToLimit(
        merged,
        this.settings.trashMaxItems
      );
      await this.app.vault.modify(existing, trimmed);
    }
  }

  /**
   * v1.4.3: 把 _trash.md 内容裁剪到最多 limit 条（保留最新的），
   *         返回裁剪后的完整文本。limit <= 0 表示不裁剪。
   *
   *   逻辑：以 `## 已删除 ...` 行作为每条记录的分界，切成 N 条；
   *         如果 N > limit，则丢掉最前面 N-limit 条，保留最新的 limit 条。
   *         文件头的说明块（`# Memoria 回收站` 及其 > 引用）永远保留。
   */
  private trimTrashToLimit(raw: string, limit: number): string {
    if (!limit || limit <= 0) return raw;

    const lines = raw.split(/\r?\n/);
    const delHeaderRe = /^##\s+已删除\s+/;

    // 找到所有 "## 已删除 ..." 行的行号
    const headerIdxs: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (delHeaderRe.test(lines[i])) headerIdxs.push(i);
    }
    if (headerIdxs.length <= limit) return raw;

    // 保留最新的 limit 条 => 从第 (N - limit) 条开始保留
    const keepFromIdx = headerIdxs[headerIdxs.length - limit];
    // 文件头：保留从开头到第一条 "## 已删除" 之前的所有内容
    const headEndIdx = headerIdxs[0];
    const headPart = lines.slice(0, headEndIdx);
    const keptPart = lines.slice(keepFromIdx);
    // 拼回时在文件头和首条保留记录间保证恰好一个空行
    while (headPart.length && headPart[headPart.length - 1].trim() === "") {
      headPart.pop();
    }
    return headPart.join("\n") + "\n\n" + keptPart.join("\n");
  }

  /**
   * 原地移除所有"空日期标题"：
   *   ## 2025-06-28 周六     <- 下方没有任何 - HH:MM 行的标题将被删除
   */
  private removeOrphanDateHeaders(lines: string[]): void {
    const dateRe = /^##\s+\d{4}-\d{2}-\d{2}(?:\s+.+)?$/;
    const memoRe = /^- \d{2}:\d{2}/;
    const nextBlockRe = /^#{1,2}\s+/;

    // 从后往前扫，遇到日期标题就检查它到下一个 header 之间有没有 memo
    const toDelete: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (!dateRe.test(lines[i])) continue;
      let hasMemo = false;
      for (let j = i + 1; j < lines.length; j++) {
        if (nextBlockRe.test(lines[j])) break;
        if (memoRe.test(lines[j])) {
          hasMemo = true;
          break;
        }
      }
      if (!hasMemo) toDelete.push(i);
    }
    // 从后往前删，避免 index 错位
    for (let k = toDelete.length - 1; k >= 0; k--) {
      lines.splice(toDelete[k], 1);
    }
  }

  /** 切换置顶（追加/移除 #置顶 标签） */
  async togglePinned(memo: Memo): Promise<void> {
    await this.toggleReservedTag(memo, PIN_TAG);
  }

  /** 切换收藏（追加/移除 #收藏 标签） */
  async toggleStarred(memo: Memo): Promise<void> {
    await this.toggleReservedTag(memo, STAR_TAG);
  }

  private async toggleReservedTag(memo: Memo, tag: string): Promise<void> {
    const has = memo.tags.includes(tag);
    let newContent: string;
    if (has) {
      newContent = stripMemoTags(memo.content, new Set([tag])).text;
      newContent = newContent
        .split("\n")
        .map((l) => l.replace(/[ \t]+$/, ""))
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      // Bug fix (v1.1.2): 若去完后整条笔记什么都不剩，
      //   之前用 " "（单空格）占位会被 renderMemo 写成一条"内容为空格"的诡异笔记，
      //   严重时还会让这条 memo 在 UI 上彻底消失（stripTags 后文本为空 + 无图 + 无标签）。
      //   现在的策略：直接"退化为"一条只有原标签的占位内容，保证笔记可见、可再编辑；
      //   真正想彻底删除 memo 应该走"删除"菜单，而不是通过取消置顶/收藏隐式删除。
      if (newContent === "") {
        newContent = `（已取消${tag}）`;
      }
    } else {
      // 追加到**首行末尾**，确保 renderMemo 后 #tag 在 "- HH:MM XXX #tag" 行上
      // 这样后续 parser 解析时一定能通过 extractTags 识别出来
      const lines = memo.content.split("\n");
      if (lines.length === 0 || lines[0].trim() === "") {
        lines[0] = `#${tag}`;
      } else {
        lines[0] = `${lines[0].replace(/\s+$/, "")} #${tag}`;
      }
      newContent = lines.join("\n");
      // 注意：这里 **不** 调用 trim()，因为那会把内容末尾的图片块换行吃掉，
      // 不影响内容但可能影响 parser 的行号范围一致性
    }
    await this.editMemo(memo, newContent);
  }

  /**
   * 保存二进制图片到附件目录
   * 文件名：memoria-YYYYMMDD-HHmmss-随机.<ext>
   */
  async saveImageAttachment(
    bytes: ArrayBuffer,
    extension: string
  ): Promise<string> {
    const folder = normalizePath(this.settings.attachmentFolder);
    await this.ensureFolder(folder);
    const now = new Date();
    const stamp =
      now.getFullYear().toString() +
      pad(now.getMonth() + 1) +
      pad(now.getDate()) +
      "-" +
      pad(now.getHours()) +
      pad(now.getMinutes()) +
      pad(now.getSeconds());
    const rand = Math.random().toString(36).slice(2, 6);
    const ext = (extension || "png").replace(/^\./, "").toLowerCase();
    const path = `${folder}/memoria-${stamp}-${rand}.${ext}`;
    await this.app.vault.createBinary(path, bytes);
    return path;
  }

  private async ensureFolder(folder: string): Promise<void> {
    const exists = this.app.vault.getAbstractFileByPath(folder);
    if (!exists) {
      await this.app.vault.createFolder(folder);
    }
  }

  /**
   * 智能插入一条 memo 到 raw 文本：
   *  - 没有 "# {year}" 标题则头部加上
   *  - 已有对应日期分组，插入到该组末尾
   *  - 没有日期分组，按日期升序新建分组
   */
  private insertMemoIntoYear(
    raw: string,
    year: string,
    date: string,
    weekday: string,
    time: string,
    content: string
  ): string {
    const lines = raw.split(/\r?\n/);
    const yearHeader = `# ${year}`;
    const dateHeader = `## ${date} ${weekday}`;
    const memoBlock = renderMemo(time, content);

    let yearLine = lines.findIndex((l) => l.trim() === yearHeader);
    if (yearLine < 0) {
      if (lines.length && lines[0].trim() !== "") {
        lines.unshift("", yearHeader, "");
      } else {
        lines.unshift(yearHeader, "");
      }
      yearLine = lines.findIndex((l) => l.trim() === yearHeader);
    }

    const dateRe = new RegExp(`^##\\s+${date}(?:\\s+.+)?$`);
    const dateLine = lines.findIndex((l) => dateRe.test(l));

    if (dateLine >= 0) {
      let end = lines.length;
      for (let i = dateLine + 1; i < lines.length; i++) {
        if (/^#{1,2}\s+/.test(lines[i])) {
          end = i;
          break;
        }
      }
      // v1.6.1: 同日期块内按时间升序找正确插入位置，而不是一律追加到末尾。
      //   旧行为对 addMemo 没问题（新笔记时间总是当天最晚），
      //   但 editMemoDateTime 可以把时间改到任意过去时刻，如果还追加到末尾，
      //   文件里的时间顺序会错乱（23:05 出现在 16:56 前面），Memoria 规范被破坏。
      //   策略：扫 dateLine+1..end 范围内的 `- HH:MM` 行，找第一个比新时间晚的行，
      //   插到它之前；都 ≤ 新时间就追加到末尾（和原行为一致）。
      const timeRe = /^-\s+(\d{2}:\d{2})(?:\s|$)/;
      let insertBeforeIdx = -1;
      for (let i = dateLine + 1; i < end; i++) {
        const tm = lines[i].match(timeRe);
        if (tm && tm[1] > time) {
          insertBeforeIdx = i;
          break;
        }
      }
      if (insertBeforeIdx >= 0) {
        // 向上退回所有前导空行（避免在空行之前插入，造成连续 3 个空行）
        let at = insertBeforeIdx;
        while (at > dateLine + 1 && lines[at - 1].trim() === "") {
          at--;
        }
        lines.splice(at, 0, memoBlock, "");
        return lines.join("\n");
      }
      // 所有已有 memo 时间都 ≤ 新时间：追加到日期块末尾（保持原行为）
      const insertAt = this.trimTrailingBlank(lines, dateLine + 1, end);
      lines.splice(insertAt, 0, "", memoBlock);
      return lines.join("\n");
    }

    // 新日期分组：在同一年内按日期升序插入
    // 规则：找到第一个 `## yyyy-MM-dd` 日期 > 当前日期的行，插在它之前；
    //       都比当前日期小则追加到文件末尾。
    // v1.1.14: 保险 —— 如果文件里意外有下一个 `# YYYY`（极端场景，如用户手动合并了
    //   两年内容到同一文件），扫描到下一个年份大标题时立刻停止，避免"穿透"到邻年。
    const allDateRe = /^##\s+(\d{4}-\d{2}-\d{2})/;
    const nextYearRe = /^#\s+\d{4}\s*$/;
    let insertIdx = -1;
    let scanEnd = lines.length;
    for (let i = yearLine + 1; i < lines.length; i++) {
      if (nextYearRe.test(lines[i])) {
        scanEnd = i;
        break;
      }
    }
    for (let i = yearLine + 1; i < scanEnd; i++) {
      const m = lines[i].match(allDateRe);
      if (m && m[1] > date) {
        insertIdx = i;
        break;
      }
    }

    if (insertIdx === -1) {
      // v1.1.14: 如果后面还有下一个 `# YYYY` 段，就把新日期插到当前年段末尾
      //   （scanEnd 前），而不是整个文件末尾；否则新笔记会跑到下一年后面去。
      if (scanEnd < lines.length) {
        // 回退到 scanEnd 之前的最后一行非空内容后一行
        let endOfYear = scanEnd;
        while (endOfYear > yearLine + 1 && lines[endOfYear - 1].trim() === "") {
          endOfYear--;
        }
        const block = [dateHeader, "", memoBlock, ""];
        lines.splice(endOfYear, 0, "", ...block);
        return lines.join("\n");
      }
      // 追加到文件末尾：保证前面有一个空行分隔，本块内容 dateHeader + 空行 + memoBlock
      // Bug fix (v1.1.2): 之前 block.filter((_, i) => i > 0) 会跳过前导空行但保留结尾空行，
      //   导致第一次在某年写笔记时，拼接出 "上一段内容##日期" 这样没空行的结构，
      //   解析器依赖 `## ` 行首识别日期头，会因此导致这条笔记无法被解析/定位错位。
      // 现在改为：显式确保尾部恰好 1 个空行，然后追加 [dateHeader, "", memoBlock, ""]
      while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
      lines.push("", dateHeader, "", memoBlock, "");
      return lines.join("\n");
    }

    // 在 insertIdx 前插入：前空行 + 日期头 + 空行 + memo + 空行
    const block = ["", dateHeader, "", memoBlock, ""];
    lines.splice(insertIdx, 0, ...block);
    return lines.join("\n");
  }

  private trimTrailingBlank(
    lines: string[],
    from: number,
    to: number
  ): number {
    let last = from;
    for (let i = from; i < to; i++) {
      if (lines[i].trim() !== "") last = i + 1;
    }
    return last;
  }
}


function pad(n: number): string {
  return n.toString().padStart(2, "0");
}
