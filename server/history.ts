import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { summarySchema, type AbilityResult, type Summary } from "../shared/pulse";
import { evaluate, groupKey } from "./ability";

const historySchema = z.object({
  version: z.literal(1),
  entries: z.array(z.object({ agent: z.string(), summary: summarySchema })),
  groups: z.array(z.object({
    key: z.string(),
    rounds: z.number().int().min(0).max(3),
    total: z.number().int().min(0).max(9),
    dropped: z.boolean(),
  })),
});
type History = z.infer<typeof historySchema>;

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function read(file: string): History {
  try {
    return historySchema.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { version: 1, entries: [], groups: [] };
    }
    throw new Error("本机 Model Pulse 历史读取失败，请检查文件权限和格式。");
  }
}

export class HistoryStore {
  private readonly file: string;
  private data?: History;

  constructor(private readonly directory: string) {
    this.file = join(directory, "history.json");
  }

  list(host: string, agentId: string): Summary[] {
    this.data ??= read(this.file);
    const agent = hash(JSON.stringify([host, agentId]));
    return this.data.entries.filter((item) => item.agent === agent)
      .slice(0, 12).map((item) => item.summary);
  }

  // All plugin RPCs share one process. Keep the bounded read / update / rename
  // synchronous so two agents finishing together advance the same baseline in order.
  append(
    agentId: string,
    result: Omit<Summary, "ability">,
    test: { seed: number; results: AbilityResult[]; configurationChanged: boolean } | null,
  ) {
    const current = read(this.file);
    const agent = hash(JSON.stringify([result.route.host, agentId]));
    let groups = current.groups;
    const summary: Summary = { ...result, ability: null };
    if (test) {
      const group = groupKey(result.route, result.channel);
      const key = group && hash(group);
      const previous = groups.find((item) => item.key === key);
      const comparable = !!key && !test.configurationChanged;
      const { ability, next } = evaluate(test.seed, test.results, previous, comparable);
      if (comparable && result.route.warnings.length) {
        ability.notes.push("部分配置缺失，仅与相同渠道、相同已知配置和缺失项的手动样本比较。");
      }
      summary.ability = ability;
      if (key && next.rounds > 0) {
        groups = [{ ...next, key }, ...groups.filter((item) => item.key !== key)].slice(0, 128);
      }
    }
    const entries = [{ agent, summary }, ...current.entries].slice(0, 100);
    const updated = historySchema.parse({ version: 1, entries, groups });
    const temp = join(this.directory, `.history-${randomUUID()}.tmp`);
    try {
      mkdirSync(this.directory, { mode: 0o700, recursive: true });
      writeFileSync(temp, JSON.stringify(updated), { mode: 0o600, flag: "wx" });
      renameSync(temp, this.file);
      this.data = updated;
    } catch {
      try {
        rmSync(temp, { force: true });
      } catch {
        // Directory permissions can prevent both the write and cleanup.
      }
      throw new Error("本机摘要写入失败。请检查目录权限或磁盘空间后重试。");
    }
  }
}
