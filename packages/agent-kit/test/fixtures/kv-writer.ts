/** A process of its own that adds `count` items to one list: `kv-writer.ts <file> <name> <count>`. */
import { Database } from "bun:sqlite";
import { sqliteKv } from "../../src/index.ts";

const [file = "", name = "", count = "0"] = process.argv.slice(2);
const kv = sqliteKv({ db: new Database(file) });
for (let i = 0; i < Number(count); i++)
  await kv.update("all", (v) => [
    ...((v as string[] | undefined) ?? []),
    `${name}${i}`,
  ]);
