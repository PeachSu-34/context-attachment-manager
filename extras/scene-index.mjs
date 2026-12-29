// Local, session-scoped reference search. Only identifiers and dimensions are printed.
import { homedir } from "node:os";
import { join } from "node:path";
import { loadThreadIndex, verifiedImages } from "../plugin/src/adapters/codex/thread-index.ts";
import { THREAD_ID } from "../plugin/src/core/selection.ts";

const id = process.env.CODEX_THREAD_ID ?? "";
if (!THREAD_ID.test(id)) throw Error("Run inside a Codex session");
const query = process.argv.slice(2).join(" ").normalize("NFKC").toLowerCase().trim();
if (!query) throw Error("Provide a building name, view name or image ID");
const index = loadThreadIndex(join(process.env.CODEX_HOME || join(homedir(),".codex"),"sessions"),id);
const originals = verifiedImages(index);
const seen = new Set();
let hits = 0;
for (const im of [...index.images].reverse()) {
  const label = [im.name, im.id, index.notes.get(im.id)?.line].filter(Boolean).join(" ");
  if (!label.normalize("NFKC").toLowerCase().includes(query) || seen.has(im.contentId)) continue;
  if (!originals.available(im)) continue;
  seen.add(im.contentId);
  console.log(im.id, im.width, im.height);
  if (++hits === 20) break;
}
if (!hits) console.log("NO_MATCH");
