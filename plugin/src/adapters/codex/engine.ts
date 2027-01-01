// Purpose: the engine's part for Codex (v0.11: split from proxy.ts, docs/history/v0.11/plan.md): where its requests go, which
// task and turn a request belongs to (Codex's own headers), whether the task needs rewriting, and the rewrite
// of a full Responses input on either transport using the task's index and selection.
// P2: requests of threads with unchecked images are rewritten. v0.3: automatic selection. v0.7: subagents and side
// chats. v0.8: feature lines. v0.10: images put back after a compaction. 2026-10-22: Codex logged in with an API key
// goes to api.openai.com/v1. 0.11.2: a placeholder keeps the notes it first went out with.
// Input: request headers and bodies, the thread's rollout and selection. Output: the body to send and a report.

import { isCompactionItem, lastCompaction } from "../protocols/openai-responses/compaction.ts";
import type { IncomingHttpHeaders } from "node:http";
import { join } from "node:path";
import { decodeBody, encodeBody, hasUnsafeInteger, type ParsedBody } from "../../core/engine/transport.ts";
import { BodyTooLarge } from "../../core/engine/request-body.ts";
import { revisionQuestion, type Described } from "../../core/words.ts";
import { ambiguousRevisions } from "../../core/revision-match.ts";
import { groupOriginals } from "./ws-images.ts";
import { hasCopyReader } from "./history-readers.ts";
import { pngThumbnail } from "../../core/thumbnail.ts";
import { nativeVideoImageKeys } from "./video-native.ts";
import { hasNativeAudio, nativeOwner, nativeReplay } from "./native-audio.ts";
import { currentLang } from "./language.ts";
import { effectiveSelection, sideChatSelection } from "./selection.ts";
import { selectionDir, type Selection } from "../../core/selection.ts";
import { findImages, type ImageRef } from "../protocols/openai-responses/images.ts";
import { addCodexCompacted, rewriteItems } from "../protocols/openai-responses/rewrite.ts";
import { codexHome } from "./codexconfig.ts";
import { notesBy, type Notes } from "../../core/notes.ts";
import { autoChoice, earlierCopies, inTurnOut, inTurnTriggers } from "../../core/session.ts";
import { pixelHashOf, sessionMetaOf, sideChatOrigin, verifiedImages, writesNotes, type IndexedImage, type ThreadIndex } from "./thread-index.ts";
import { sideChatIndex } from "./side-chat.ts";
import { canonicalSelection, compactedImages, inferSideRecalled } from "./recalled.ts";
import { compactedHistory } from "./compacted-history.ts";
import { fitsImageLine } from "./image-batch.ts";
import { screenshotGroups } from "./screenshot-groups.ts";
import { loadRequestIndex } from "./request-index.ts";
import type { CheckOmissions } from "./request-reader.ts";
import { applyHandoff, type Offer } from "../protocols/handoff.ts";
import { generatedOmissions, type Access } from "./generated.ts";
import { earlierReplayNotes, fitReplay, replayTurn, type ReplayBudget } from "./replay.ts";
import { fitHistory, historyBytes } from "./history-budget.ts";
import { hasLogReader } from "./tool-logs.ts";
import { isUserThread } from "./binding.ts";

type Json = Record<string, any>;
export const UPSTREAM_HOST = "chatgpt.com";
// Where Codex logged in with an API key sends its requests without the plugin (its base URL https://api.openai.com/v1).
export const OPENAI_API_HOST = "api.openai.com";
export const CODEX_BASE = "/backend-api/codex/";

// Which task a request belongs to, from Codex's own turn metadata header.
// v0.7: and where that task came from: a side chat (a fork Codex keeps in memory only) names the task it was forked
// from, a subagent its parent (also in Codex's own header).
export type RequestIdentity = { threadId: string | null; turnId: string | null; windowId: string | null; forkedFrom: string | null; parentThreadId: string | null; subagentKind: string | null; turnTrigger: string | null };
export function requestIdentity(headers: IncomingHttpHeaders): RequestIdentity {
  let meta: Json = {};
  try { meta = JSON.parse(String(headers["x-codex-turn-metadata"] ?? "{}")); } catch { /* not JSON */ }
  const header = (name: string) => { const value = headers[name]; return (Array.isArray(value) ? value[0] : value) || null; };
  return {
    threadId: meta.thread_id ?? meta.session_id ?? null, turnId: meta.turn_id ?? null, windowId: header("x-codex-window-id"),
    forkedFrom: meta.forked_from_thread_id ?? null, parentThreadId: meta.parent_thread_id ?? header("x-codex-parent-thread-id"), subagentKind: meta.subagent_kind ?? null,
    turnTrigger: meta.turn_trigger ?? null,
  };
}

// A parent thread, side chat or conflicting session cannot use a main
// thread's reader even if it happens to carry the same tool declaration.
export function nativeRequest(headers: IncomingHttpHeaders, identity: RequestIdentity) {
  const { threadId, turnId, forkedFrom, parentThreadId, subagentKind } = identity;
  if (!threadId || !turnId || forkedFrom || parentThreadId || subagentKind) return false;
  try {
    const meta = JSON.parse(String(headers["x-codex-turn-metadata"]));
    return meta.thread_id === threadId && nativeOwner(threadId, meta, turnId) &&
      headers["x-openai-subagent"] == null && (!headers["thread-id"] || headers["thread-id"] === threadId);
  } catch { return false; }
}

// The images a request carried and the base64 characters each took, under the same keys as the thread index.
export function imageSizesOf(input: Json[]): Record<string, number> {
  return Object.fromEntries(findImages(input).map((ref) => [ref.key, ref.base64Chars]));
}

// Whether a thread's requests need a rewrite: something unchecked, or automatic selection
// used at some point (v0.3), since from then on the history may hold copies the model fetched, left out of later turns.
// v0.7: a side chat's, always (v0.8: the switch for subagents and side chats is gone).
export function needsRewrite(threadId: string | null, dir = selectionDir, sessionsDir = join(codexHome(), "sessions"), forkedFrom: string | null = null): boolean {
  if (!threadId) return false;
  try {
    if (sideChatOrigin(threadId, forkedFrom, sessionsDir)) return true;
    const selection = effectiveSelection(threadId, sessionsDir, dir);
    return Object.keys(selection.unchecked).length > 0 || !!selection.autoSince;
  } catch { return false; }
}

// The turn a request belongs to, as numbered in the index; a turn not written to the rollout yet comes after the last.
// Without a turn id the last one counts as current, so its images are sent rather than left out.
export function currentTurnOf(index: ThreadIndex, turnId: string | null): number {
  if (!turnId) return index.turns;
  return index.turnNumbers.get(turnId) ?? index.turns + 1;
}

// 0.11.2: what a placeholder shows of an image's notes: the ratings noted by its own turn, or, for an image from
// before Codex's latest compaction, everything noted by then (the replies that held it are gone from the request). A
// rating noted later is in the model's own reply; added to a placeholder that went out before, it changed the request
// from that image on, and Codex's backend reads its prompt cache only up to the first difference (measured
// 2026-11-14). The index and the panel keep every rating.
export function shownNotes(index: ThreadIndex, image: IndexedImage, beforeItem?: number): Notes | undefined {
  if (index.compaction && image.item < index.compaction.before) return index.compaction.notes.get(image.id);
  return notesBy(index.notes.get(image.id), image.turn, beforeItem);
}

// A client may omit older replies even when its current turn aligns. Only
// freeze a placeholder when subsequent records survive in assistant output.
// Match in order, preserving repetitions, without reading tool or image data.
function lastMissingReply(index: ThreadIndex, input: Json[]): number {
  const records = (item: Json): string[] => item?.type === "message" && item.role === "assistant" && Array.isArray(item.content)
    ? item.content.flatMap((part: Json) => part?.type === "output_text" && typeof part.text === "string" &&
      part.text.includes("(cam") ? [part.text] : []) : [];
  const marker = lastCompaction(input, index.compaction?.marker);
  const wire = input.slice(marker + 1).flatMap(records);
  const items = index.items ?? [];
  const start = index.compaction?.before ?? 0;
  let seen = 0, missing = -1;
  for (let i = start; i < items.length; i++) {
    for (const text of records(items[i])) {
      if (wire[seen] === text) seen++;
      else missing = i;
    }
  }
  return missing;
}

// Code mode can forward just the image from a verified CAM fetch. Label that
// occurrence identically on deltas and full replays. Use the fetch's turn:
// treating it as an earlier, permanently included image would retroactively
// change the original placeholder into a duplicate and break the prefix.
export function currentAlias(index: ThreadIndex, ref: ImageRef, current: number): Described | undefined {
  const copy = index.copies.get(ref.key);
  if (!copy?.alias || copy.turn !== current || ref.fetchedId || !ref.base64Chars || !ref.mime) return;
  const original = index.aliases?.get(copy.alias);
  if (!original || original.id !== copy.of || original.contentId !== ref.contentId || original.mime !== ref.mime) return;
  return { ...original, turn: copy.turn };
}

// P2: replace the thread's unchecked images with placeholders. Whenever the body cannot be handled safely it is
// forwarded unchanged and the reason is logged; the report never contains conversation content.
// v0.3: with automatic selection on, the images of earlier turns that are not pinned instead; in either mode, copies
// the model fetched in an earlier turn.
// v0.7: a side chat's request carries the history of the task it came from: that task's index, with every one of its
// turns counting as earlier (sideChatSelection).
// v0.12: `pre`, the body the engine already decoded and parsed (transport.ts, parseBody); it is not parsed again.
export function rewriteBody(original: Buffer, encoding: string | undefined, threadId: string, sessionsDir: string, dir = selectionDir, turnId: string | null = null, forkedFrom: string | null = null, pre?: ParsedBody, options: { deferEncode?: boolean; resumeGroups?: boolean; handoff?: Offer | null; replayBudget?: ReplayBudget; native?: boolean } = {}): { body: Buffer; raw?: Buffer; report: Json } {
  const decoded = pre?.decoded ?? decodeBody(original, encoding);
  if (!decoded) return { body: original, report: { skipped: "undecodable body" } };
  const text = pre?.text ?? decoded.toString("utf8");
  let json: Json;
  try { json = pre?.json ?? JSON.parse(text); } catch { return { body: original, report: { skipped: "unparsable body" } }; }
  const budget = options.replayBudget;
  const input = json.input;
  // Ordinary buffered requests already have a final serialization below.
  // Reuse it as the capacity check. Restorations or handoffs can expand
  // the request substantially and must be priced on the first pass.
  const quick = budget && !budget.confirmedOnly && decoded.length <= budget.limit &&
    !options.handoff && Array.isArray(input) && !input.some(isCompactionItem)
    ? {...budget,confirmedOnly:true} : undefined;
  const rewrite = (amount?: ReplayBudget) => rewriteCodexInput({ json, text }, threadId, sessionsDir, dir,
    turnId, forkedFrom, undefined, options.resumeGroups, options.handoff, undefined, amount, options.native);
  let { changed, report } = rewrite(quick ?? budget);
  if (!changed) return { body: original, report };
  let next = Buffer.from(JSON.stringify(json), "utf8");
  if (quick && next.length > quick.limit) {
    json.input = input;
    ({ changed,report } = rewrite(budget));
    if (!changed) return { body:original,report };
    next = Buffer.from(JSON.stringify(json), "utf8");
  }
  const summary = { ...report, decodedBefore: decoded.length, decodedAfter: next.length, encodedBefore: original.length };
  if (options.deferEncode) return { body: next, raw: next, report: summary };
  const body = encodeBody(next, encoding);
  return { body, report: { ...summary, encodedAfter: body.length } };
}

// Both the buffered and streaming readers hand over the whole input sequence, including tool call pairs.
// Only the buffered path can fall back to the original bytes when rewriting is unsafe.
export function rewriteCodexInput({ json, text }: Pick<ParsedBody, "json" | "text">, threadId: string, sessionsDir: string, dir: string,
  turnId: string | null, forkedFrom: string | null, access?: Access, resumeGroups = false, handoff?: Offer | null,
  checkOmissions?: CheckOmissions, replayBudget?: ReplayBudget, native = true): { changed: boolean; report: Json } {
  if (!Array.isArray(json.input)) return { changed: false, report: { skipped: "no input array" } };
  if (hasUnsafeInteger(text)) return { changed: false, report: { skipped: "integer beyond 2^53 would change when re-serialized" } };
  const origin = sideChatOrigin(threadId, forkedFrom, sessionsDir);
  const side = origin ? sideChatSelection(origin, sessionsDir, dir) : null;
  const saved = side ?? effectiveSelection(threadId, sessionsDir, dir);
  let index: ThreadIndex;
  try {
    index = origin ? sideChatIndex(sessionsDir, dir, threadId, origin, json.input) : loadRequestIndex(sessionsDir, threadId, json.input, turnId);
  } catch {
    // No trustworthy numbering. Keep incoming originals (including for the streaming reader).
    // A manual exclusion still applies to its exact occurrence key, without inferring any new ids.
    if (!saved.auto && Object.keys(saved.unchecked).length) {
      const rewritten = rewriteItems(json.input, ref => {
        const mark = saved.unchecked[ref.key];
        return mark ? { ...ref, id: mark.id, turn: null } : undefined;
      }, new Set(Object.keys(saved.unchecked)), () => null, currentLang());
      json.input = rewritten.items;
      return { changed: !!rewritten.report.replaced.length, report: { historyUnavailable: true, images: rewritten.report.images,
        replaced: rewritten.report.replaced.map(({ key: _key, ...rest }) => rest) } };
    }
    return { changed: false, report: { historyUnavailable: true } };
  }
  const replay = resumeGroups && saved.auto && !origin && !index.requestAmbiguous;
  const result = rewriteIndexedInput(json, index, saved, sessionsDir, turnId, origin, { access, readerDir: dir,
    nativeDir: native && !forkedFrom ? dir : undefined, featureAfterTools: replay || undefined, checkOmissions,
    budget: replayBudget && { ...replayBudget, group: replay ? "replay" : undefined } });
  // External images live only in this outbound result, never in local numbering.
  if (handoff && !origin && saved.auto && !index.requestAmbiguous && !index.compaction && !result.report.unknown) {
    const applied = applyHandoff("codex", json.input, handoff);
    if (applied) {
      json.input = applied.list;
      result.changed = true;
      result.report.handoff = { images: applied.images };
    }
  }
  if (replay && result.changed) {
    const plan = groupOriginals(json.input, findImages(json.input), "replay");
    if ("input" in plan) json.input = plan.input;
  }
  return result;
}

// A managed full frame has already verified the request prefix. Use that
// exact snapshot for both the rewrite and the next continuation's cursor.
type RewriteOptions = {
  readerDir?: string;
  nativeDir?: string;
  access?: Access; featureAfterTools?: boolean; checkOmissions?: CheckOmissions;
  budget?: ReplayBudget;
  folded?: ReadonlySet<string>;
  // Isolated replays only. Never set from a request, preference or proxy.
  // Previously included upload occurrences, bound to their original bytes.
  replayUploads?: ReadonlyMap<string,string>;
};
type RenderContext={
  index:ThreadIndex; selection:Selection; sessionsDir:string; turnId:string|null; origin:string|null;
  requestImages:ImageRef[];
  history?: (omitted: ReadonlySet<string>) => ReturnType<typeof compactedHistory>;
};
const audioNote = (text: string) => ({ type: "message", role: "developer", content: [{ type: "input_text", text }] });
export function rewriteIndexedInput(json: Json, index: ThreadIndex, saved: Selection, sessionsDir: string,
  turnId: string | null, origin: string | null, options: RewriteOptions = {}) {
  // Price the smaller input before deciding whether images and logs fit.
  // Insert any missing-audio list only after position-sensitive operations.
  let audio: ReturnType<typeof nativeReplay>;
  // Oversized requests may shrink existing audio in place. Do not expand
  // a manifest-only input or change the image slots used by ingress proof.
  if (options.nativeDir && !origin && turnId && !options.access && !json.previous_response_id &&
      (!options.checkOmissions || hasNativeAudio(json.input))) {
    try { audio = nativeReplay(json, index, sessionsDir, options.nativeDir, saved, turnId, currentLang(), !!options.budget); }
    catch { /* Unverifiable inputs keep the original sound. */ }
  }
  if (!audio) return rewriteVisualInput(json, index, saved, sessionsDir, turnId, origin, options);
  const body = { ...json, input: audio.input };
  // Reserve the base manifest without shifting original request positions.
  const budget = options.budget;
  let note = audio.manifest ? audioNote(audio.manifest) : undefined;
  const reservedBytes = note ? Buffer.byteLength(JSON.stringify(note)) + Number(body.input.length > 0) : 0;
  if (options.checkOmissions && audio.report.savedBytes <= reservedBytes)
    return rewriteVisualInput(json, index, saved, sessionsDir, turnId, origin, options);
  if (note && budget) {
    options = { ...options, budget: { ...budget, reservedBytes } };
  }
  const result = rewriteVisualInput(body, index, saved, sessionsDir, turnId, origin, options);
  if (result.report.skipped) return result;
  let report = audio.report;
  if (audio.comparisons && budget && turnId) {
    try {
      const pressure = budget.pressure?.bind(index, turnId, canonicalSelection(index, saved));
      const limit = Math.min(budget.limit, pressure?.limit ?? Infinity);
      for (const trial of audio.comparisons(body.input)) {
        const notice = trial.manifest ? audioNote(trial.manifest) : undefined;
        const input = notice ? [...trial.input, notice] : trial.input;
        if (historyBytes({ ...json, input }, budget, limit) > limit) continue;
        body.input = trial.input;
        report = trial.report;
        note = notice;
        break;
      }
    } catch { /* An unpriceable comparison leaves the verified base intact. */ }
  }
  if (note) {
    report.savedBytes -= Buffer.byteLength(JSON.stringify(note)) + Number(body.input.length > 0);
    let at = lastCompaction(body.input, index.compaction?.marker) + 1;
    while (body.input[at]?.type === "additional_tools") at++;
    body.input = [...body.input.slice(0, at), note, ...body.input.slice(at)];
  }
  json.input = body.input;
  return { changed: true, report: { ...result.report, nativeAudio: report } };
}

function rewriteVisualInput(json: Json, index: ThreadIndex, saved: Selection, sessionsDir: string,
  turnId: string | null, origin: string | null, options: RewriteOptions) {
  // All trial renders start with the same occurrences. A log candidate
  // only substitutes text in place, never changing an image or its slot.
  const selection = canonicalSelection(index, saved);
  let refs = findImages(json.input);
  // A whole screenshot that cannot fit even a single MCP result must
  // survive both ordinary rollover and pressure cuts this turn. This
  // temporary view must not create user pins or revive previous turns.
  if (selection.auto && !origin && !options.access) {
    const current = currentTurnOf(index, turnId);
    const keep = (im: IndexedImage) => im.turn === current && im.replaceable && im.kind === "tool" &&
      im.base64Chars > 0 && !fitsImageLine(im);
    if (index.images.some(keep))
      index = { ...index, images: index.images.map(im => keep(im) ? { ...im, replaceable: false } : im) };
  }
  const nativeVideoKeys = nativeVideoImageKeys(json.input, refs, index.nativeVideoKeys);
  if (nativeVideoKeys) {
    // Keep native frames out of automatic planning without mutating the
    // panel's index, historical numbering or manual selection.
    index = { ...index, nativeVideoKeys };
    if (selection.auto) {
      index.images = index.images.filter(im => !nativeVideoKeys.has(im.key));
      refs = refs.filter(ref => !nativeVideoKeys.has(ref.key));
    }
  }
  // Price exactly the same manifest in every trial, including HTTP requests
  // to registered providers which have no official replay budget.
  const dir = options.readerDir;
  let plan: ReturnType<typeof compactedHistory> | null;
  const history = index.compaction && turnId && !origin && !options.access && dir
    ? (omitted: ReadonlySet<string>) => {
        if (plan === undefined) plan = compactedHistory(json, index, selection, turnId, dir, refs, omitted) ?? null;
        return plan ?? undefined;
      } : undefined;
  const context={index,selection,sessionsDir,turnId,origin,requestImages:refs,history};
  const budget=options.budget;
  if (budget && turnId && !origin && !options.access && !options.replayUploads &&
      replayTurn(index,turnId,selection) && isUserThread(sessionMetaOf(sessionsDir,saved.threadId))) {
    const render = (body: Json, amount: ReplayBudget, folded?: ReadonlySet<string>) =>
      renderIndexed(body, context, { ...options, budget: amount, folded });
    const canReadLogs = () => hasLogReader(json, index, turnId, budget.dir);
    return fitHistory(json, index, turnId, selection, budget, render, canReadLogs) ?? render(json, budget);
  }
  return renderIndexed(json, context, options);
}

function renderIndexed(json: Json, context:RenderContext, options: RewriteOptions,
  trial?: {cuts: ReadonlyMap<string,number>; limit:number; verify?: CheckOmissions;
    earlier?: ReadonlyMap<string,number>}): { changed: boolean; report: Json } {
  const { access } = options;
  const {index,selection,sessionsDir,turnId,origin,requestImages}=context;
  const threadId = selection.threadId;
  // Keep log replay and usage accounting in the caller. Only skip the
  // image renderer when neither the wire nor the index has any media.
  if(selection.auto&&!origin&&!access&&!options.checkOmissions&&!index.compaction&&
      !index.images.length&&!index.copies.size&&!requestImages.length)
    return {changed:false,report:{auto:true,images:0,replaced:[],locked:[],sentImageHashes:[],generatedPolicy:"sequential-v9"}};
  // v0.8: feature lines in a task's own requests, not a side chat's or a subagent's.
  const features = !origin && writesNotes(sessionsDir, threadId);
  const current = origin ? index.turns + 1 : currentTurnOf(index, turnId);
  const copies = earlierCopies(index, current);
  for (const key of options.folded ?? []) {
    const copy=index.copies.get(key);
    if(copy)copies.set(key,copy.of);
  }
  // A switch to manual must hide exact CAM copies of excluded originals,
  // while independent appearances of the same bytes stay selectable.
  // Side chats have no rollout for their own calls, only the wire output.
  if (!selection.auto && (origin || index.copies.size) && Object.keys(selection.unchecked).length) {
    const inferred = origin && inferSideRecalled(json.input, requestImages, index);
    const excluded = new Map(index.images.filter(im => selection.unchecked[im.key]?.id === im.id).map(im => [im.id, im]));
    for (const ref of requestImages) {
      const copy = index.copies.get(ref.key);
      const id = inferred ? ref.fetchedId ?? inferred(ref) : copy?.turn === current ? copy.of : null;
      if (!id) continue;
      const original = excluded.get(index.aliases?.get(id)?.id ?? id);
      if (original?.base64Chars && original.mime === ref.mime && original.contentId === ref.contentId) copies.set(ref.key, original.id);
    }
  }
  if (copies.size && index.items) {
    const recorded = new Map(findImages(index.items).map(ref => [ref.key, ref]));
    for (const ref of requestImages) {
      if (origin && !index.copies.has(ref.key)) continue;
      const stored = recorded.get(ref.key);
      if (!stored || stored.contentId !== ref.contentId || stored.mime !== ref.mime) copies.delete(ref.key);
    }
  }
  // v0.3: automatic selection (core/session.ts); v0.10: images sent once more for their feature line, marked in their
  // labels.
  // Parallel calls can return several consecutive output items in one request.
  const action = (item: Json) => item?.role === "assistant" || item?.type === "function_call" || item?.type === "custom_tool_call";
  const batches = (end?: number) => ({
    request: { actions: (end === undefined ? json.input : json.input.slice(0, end)).map(action),
      images: end === undefined ? requestImages : requestImages.filter(ref => ref.item < end) },
    compacted: index.compaction && index.items ? {
      actions: index.items.slice(0, index.compaction.before).map((item, i) => !index.compaction?.summaries?.has(i) && action(item)),
      images: index.images.filter(image => image.compacted),
    } : undefined,
  });
  const chosen = selection.auto ? autoChoice(index, current, selection.pinned ?? {}, features, undefined, batches) : null;
  const leaveOut = chosen?.leaveOut ?? new Set(Object.keys(selection.unchecked));
  const history = chosen && features ? context.history?.(leaveOut) : undefined;
  for (const key of history?.archived ?? []) leaveOut.add(key);
  const folded = history?.copies.size
    ? new Set([...history.copies, ...(options.folded ?? [])]) : options.folded;
  if (chosen && origin) {
    const originals = verifiedImages(index);
    for (const ref of requestImages) {
      const image = index.byKey.get(ref.key);
      if (image && leaveOut.has(ref.key) && (image.mime !== ref.mime || !originals.available(image))) leaveOut.delete(ref.key);
    }
  }
  // A provider file id carries no local bytes for CAM to fetch later.
  // Preserve the incoming reference unless the user explicitly excluded it.
  if (chosen) for (const ref of requestImages) if (!ref.base64Chars) {
    leaveOut.delete(ref.key);
    copies.delete(ref.key);
  }
  // A positive per-turn disable takes precedence over automatic omission.
  // Keep incoming originals. Do not resurrect older compacted files or
  // override an explicit manual exclusion.
  if (chosen && index.requestTurn?.disabled?.some(id => id.split("@")[0] === "codex-attachment-manager")) {
    for (const ref of requestImages) leaveOut.delete(ref.key);
  }
  const awaiting = chosen?.awaiting ?? new Set<string>();
  // Only an embedding host can supply live capability evidence. Never read this from request JSON.
  const generated = access && access.turnId === turnId && chosen && features && !origin
    ? generatedOmissions(index, sessionMetaOf(sessionsDir, threadId), json, current, selection.pinned ?? {}, access) : undefined;
  if (generated) for (const key of generated.cutoffs.keys()) leaveOut.add(key);
  const primary = selection.auto && features && !!turnId && !!index.requestTurn && !index.requestAmbiguous &&
    !index.requestTurn.disabled?.some(id => id.split("@")[0] === "codex-attachment-manager");
  // Desktop can open a standalone chat on behalf of a user. Do not
  // broaden the upstream trust rules for handoff, side chats or agents.
  const replayOwner = () => {
    const meta = sessionMetaOf(sessionsDir, threadId);
    return isUserThread(meta) || (meta?.source === "vscode" && meta.originator === "Codex Desktop" &&
      meta.thread_source === "agent_created_thread" && !meta.forked_from_id && !meta.parent_thread_id);
  };
  // Keep the user’s current references. Only retire verified tool previews on a full replay.
  const previewMB = Number(process.env.CAM_PREVIEW_BUDGET_MB ?? "6");
  if (primary && !access && !origin && !json.previous_response_id && !index.compaction &&
      index.items && index.requestTurn?.disabled && Number.isFinite(previewMB) && previewMB > 0 &&
      replayOwner()) {
    const text = json.input.filter((v: Json) => v.role === "user").at(-1)?.content;
    const question = Array.isArray(text) ? text.map(v => v.text ?? "").join(" ") : "";
    const compare = /CAM_KEEP_ALL|对比|比较|比对|全部|逐张|compare|side.by.side|all (?:views|images|angles)/i.test(question);
    const previews = requestImages.filter(r => {
      const im = index.byKey.get(r.key);
      if (!im || im.turn !== current || !im.replaceable || im.compacted || im.contentId !== r.contentId ||
          im.mime !== r.mime || im.kind !== r.kind || im.base64Chars !== r.base64Chars || !r.base64Chars ||
          !fitsImageLine(im) || index.copies.has(r.key) || index.nativeVideoKeys?.has(r.key)) return false;
      const out = json.input[r.item], saved = index.items![im.item];
      const call = json.input[r.item - 1], original = index.items![im.item-1];
      if (!call || !original || !saved || !out.call_id || saved.call_id !== out.call_id ||
          call.call_id !== out.call_id || original.call_id !== out.call_id || call.name !== original.name ||
          call.input !== original.input || call.arguments !== original.arguments || out.isError ||
          (out.status && out.status !== "completed") || !Array.isArray(out.output) ||
          out.output.filter((v: Json) => v.type === "input_image").length !== 1) return false;
      if (r.kind === "view") return call.name === "view_image" ||
        (call.name === "exec" && /\btools\.view_image\s*\(/.test(call.input));
      return r.kind === "tool" && (["browser_take_screenshot","browser_screenshot"].includes(call.name) ||
        (call.name === "exec" && /\.screenshot\s*\(/.test(call.input) && !/image_gen|cam_view_image/.test(call.input)));
    });
    const originals = verifiedImages(index);
    let bytes = previews.reduce((n,r) => n + r.base64Chars,0);
    const keep = new Set<string>();
    for (const r of previews.slice(-2)) keep.add(r.key);
    for (const r of previews) {
      const im = index.byKey.get(r.key)!;
      if (Object.hasOwn(selection.pinned ?? {},r.key) || question.includes(im.id) ||
          (im.name && question.toLowerCase().includes(im.name.toLowerCase()))) keep.add(r.key);
    }
    // A retained identical copy must actually be present. Never use visual similarity.
    const seen = new Map<string,string>();
    for (const r of [...previews].reverse()) {
      if (leaveOut.has(r.key)) continue;
      if (!compare && !keep.has(r.key) && seen.has(r.contentId) && originals.available(index.byKey.get(r.key)!)) {
        leaveOut.add(r.key);
        bytes -= r.base64Chars;
      } else {
        seen.set(r.contentId,r.key);
      }
    }
    for (const r of previews) if (leaveOut.has(r.key) && seen.has(r.contentId)) keep.add(seen.get(r.contentId)!);
    if (!compare && bytes > previewMB * 1e6) {
      for (const r of previews) {
        if (bytes <= previewMB * 1e6 * 2/3) break;
        if (keep.has(r.key) || leaveOut.has(r.key) || !originals.available(index.byKey.get(r.key)!)) continue;
        leaveOut.add(r.key);
        bytes -= r.base64Chars;
      }
    }
  }

  // Local policy: only reduce full replays of completed, recoverable ImageGen outputs.
  // Keep parallel outputs together. Retire the preceding result only after an
  // assistant message separates it from a new generation on a full replay.
  const ceiling = Number(process.env.CAM_GENERATED_BUDGET_MB ?? "6");
  let generatedGate = "ineligible";
  let retiredUploads = 0;
  let retiredRecalls = 0;
  if (Number.isFinite(ceiling) && ceiling > 0 && primary && !origin && !access && !json.previous_response_id && !index.compaction &&
      index.items && index.requestTurn?.disabled && replayOwner()) {
    const candidates = requestImages.filter(ref => {
      const im = index.byKey.get(ref.key);
      const item = json.input[ref.item];
      if (!im || im.turn !== current || im.kind !== "generated" || ref.kind !== "generated" ||
          !im.replaceable || !ref.replaceable || !im.base64Chars || im.base64Chars !== ref.base64Chars || im.contentId !== ref.contentId ||
          im.mime !== ref.mime || im.compacted || im.item == null || !fitsImageLine(im) ||
          !["custom_tool_call_output","function_call_output"].includes(item.type) || item.isError ||
          (item.status && item.status !== "completed") || !Array.isArray(item.output)) return false;
      const saved = index.items![im.item];
      const call = index.items![im.item-1];
      const wireCall = json.input[ref.item-1];
      if (!saved || saved.type !== item.type || !item.call_id || saved.call_id !== item.call_id ||
          call?.call_id !== item.call_id || wireCall?.call_id !== call.call_id ||
          wireCall.type !== call.type || wireCall.name !== call.name) return false;
      // Long generations finish through wait. Bind the result to the exact
      // saved wait call and cell, and still require a recoverable PNG below.
      const direct = item.type === "custom_tool_call_output" && call.type === "custom_tool_call" &&
        call.name === "exec" && wireCall.input === call.input && typeof call.input === "string" &&
        !/view_image|\.screenshot\s*\(/.test(call.input);
      const waited = item.type === "function_call_output" && call.type === "function_call" &&
        call.name === "wait" && typeof call.arguments === "string" && wireCall.arguments === call.arguments &&
        /"cell_id"\s*:\s*"[^"]+"/.test(call.arguments) && !call.isError &&
        (!call.status || call.status === "completed");
      return (direct || waited) &&
        Array.isArray(saved.output) && !saved.isError && !wireCall.isError &&
        saved.output.filter((v: Json) => v.type === "input_image").length === 1 &&
        item.output.filter((v: Json) => v.type === "input_image").length === 1 &&
        item.output.some((v: Json) => v.type === "input_text" && typeof v.text === "string" &&
          /Generated images are saved to [^\r\n]*generated_images[^\r\n]* as [^\r\n]+\.png by default/.test(v.text) &&
          saved.output.some((part: Json) => part.type === "input_text" && part.text === v.text));
    });
    let total = candidates.reduce((sum,r) => sum + r.base64Chars,0);
    const prompt = json.input.filter((v: Json) => v.role === "user").at(-1)?.content;
    const question = Array.isArray(prompt) ? prompt.map(v => v.text ?? "").join(" ") : prompt;
    // Remove only a negated reference clause. Preserve positive comparison
    // instructions in other clauses and explicit keep-all overrides.
    const intent = typeof question === "string" ? question.replace(
      /(?:忽略|不用|别用|不再用|不需要|无需|不要)(?:掉)?[^，。！？；,;!?\n]{0,24}?(?:参考|对比|比较|比对)/g,
      match => /CAM_KEEP_ALL/i.test(match) ? match : "") : "";
    const compare = !intent.trim() ||
      /CAM_KEEP_ALL|对比|比较|比对|全部|逐张|参考|一致|两张|多张|前一|上一|第.{1,4}张|compare|side.by.side|both|all images|previous|reference|consistent|原图|细节|高清/i.test(intent);
    const last = candidates.at(-1), prior = candidates.at(-2);
    const canRecall = !!last && !!turnId && options.budget && options.budget.group !== "ws" &&
      hasCopyReader(json,index,turnId,options.budget.dir);
    // Consecutive desktop exec calls may have no intervening assistant text.
    // Only recognize independent themes with strictly ordered LOCAL creation
    // times and adjacent, completed call/output pairs, never a parallel group.
    const continuity = /同款|同一|照着|模仿|延续|沿用|参照|风格|画风|保持|还原|相似|style|same|similar/i.test(intent);
    const independent = !continuity && /不同主题|不同题材|各自独立|不同场景|different themes|independent scenes/i.test(intent);
    const ordered = (() => {
      if (!last || !prior || !canRecall || !independent || compare || last.item !== prior.item+2 ||
          json.input.slice(prior.item+1).some((v: Json) => v.role === "user" || v.role === "developer")) return false;
      const a = index.byKey.get(prior.key)!, b = index.byKey.get(last.key)!;
      if (b.item !== a.item+2) return false;
      const items = index.items!;
      const before = items[a.item], next = items[b.item-1];
      const from = before?.internal_chat_message_metadata_passthrough;
      const to = next?.internal_chat_message_metadata_passthrough;
      return before?.type === "custom_tool_call_output" && next?.type === "custom_tool_call" &&
        next.name === "exec" && next.status === "completed" && next.call_id !== before.call_id &&
        from?.turn_id === turnId && to?.turn_id === turnId &&
        Number.isFinite(from?.create_time) && Number.isFinite(to?.create_time) && from.create_time < to.create_time;
    })();
    const sequential = last && prior && !compare && (ordered ||
      json.input.slice(prior.item+1,last.item-1).some((v: Json) => v.role === "assistant"));
    const retain = sequential ? 1 : 2;
    const uploads = requestImages.filter(r => r.source === "upload" && index.byKey.get(r.key)?.turn === current);
    if (last && canRecall && !compare && uploads.length === 1 && !index.copies.has(uploads[0].key)) {
      const ref = uploads[0], im = index.byKey.get(ref.key)!;
      const user = json.input[ref.item], original = index.items[im.item];
      const after = json.input.slice(ref.item+1);
      // A tool call or an announcement of future work is not evidence that
      // the redraw has been seen. Require a later completion message.
      const first = candidates[0];
      const reviewed = first.item > ref.item && json.input.slice(first.item+1).some((v: Json) =>
        v.role === "assistant" && Array.isArray(v.content) && v.content.some((p: Json) =>
          typeof p?.text === "string" && /(?:重绘|重画|重新生成|重做|重制|redraw|regenerat)[^。！？.!?\n]{0,28}(?:已保存|已完成|已做好|完成了|saved|complete|done)/i.test(p.text)));
      // Only a standalone redraw alongside independent new work. Preserve
      // references for style continuity, inspection and further instructions.
      const request = Array.isArray(user?.content) ? user.content
        .filter((p: Json) => p.type === "input_text" && typeof p.text === "string" &&
          !/^<image name=.+ path="[^"]+">$/.test(p.text))
        .map((p: Json) => p.text.split("## My request:").at(-1)).join(" ") : "";
      const standalone = /(?:另|顺便|额外|单独|另外|再把|also|separately)/i.test(request) &&
        /重绘|重画|重新生成|重做|重制|redraw|regenerate/i.test(request) &&
        /(?:[2-9]|\d{2,}|[两二三四五六七八九十])\s*(?:张|幅|images?|pictures?)/i.test(request);
      const preserve = /同款|同一|照着|按照|模仿|仿照|延续|沿用|参照|风格|画风|保持|还原|类似|相似|人物不变|截图|文字|像素|识别|精读|放大|细看|style|same|match|like this|similar|zoom|pixel|OCR|transcrib/i;
      if (standalone && reviewed && !preserve.test(request) && ref.item < last.item &&
          user?.role === "user" && original?.role === "user" && Array.isArray(user.content) &&
          !after.some((v: Json) => v.role === "user" || v.role === "developer") &&
          ref.part !== null && ref.replaceable && ref.base64Chars >= 3e6 && ref.mime === "image/png" &&
          im.replaceable && !im.compacted && im.part === ref.part && im.contentId === ref.contentId &&
          im.mime === ref.mime && im.base64Chars === ref.base64Chars && fitsImageLine(im) &&
          !index.nativeVideoKeys?.has(ref.key) && !Object.hasOwn(selection.pinned ?? {},ref.key) &&
          !request.includes(im.id) && !(im.name && request.includes(im.name)) && verifiedImages(index).available(im)) {
        leaveOut.add(ref.key);
        retiredUploads++;
      }
    }
    // Do not wait for a size threshold when two independent results have
    // already been separated by an assistant review. Preserve parallel groups.
    const reviewedPair = prior && canRecall && sequential && candidates.length === 2 &&
      !continuity &&
      !json.input.slice(prior.item+1).some((v: Json) => v.role === "user" || v.role === "developer");
    generatedGate = ordered ? "ordered-exec" : !last ? "none" : !prior ? "single" : compare ? "comparison" :
      !sequential ? "group" : !reviewedPair && total <= ceiling * 1_000_000 ? "below-budget" : "sequential";
    // On full HTTP replays only, fold previously reviewed CAM recalls after
    // two separate outputs, or after reviewing a single result and doing
    // text-only follow-up work. Never fold the latest result or fresh recalls.
    const followup = last ? json.input.slice(last.item+1) : [];
    const reviewedResult = followup.some((v: Json) => v.role === "assistant") &&
      followup.some((v: Json) => v.type === "custom_tool_call_output" && !v.isError &&
        Array.isArray(v.output) && v.output.length && v.output.every((part: Json) => part.type === "input_text"));
    if (options.budget && options.budget.group !== "ws" && last && !index.readerDisabled &&
        typeof question === "string" && question.trim() &&
        !/CAM_KEEP_ALL|对比|比较|比对|全部|逐张|参考|一致|原图|前后|一起看|compare|side.by.side|all images|reference|consistent|before.and.after/i.test(question) &&
        (reviewedResult || (prior && json.input.slice(prior.item+1,last.item-1).some((v: Json) => v.role === "assistant")))) {
      const recalled = requestImages.filter(r => r.item < (prior ?? last).item && index.copies.get(r.key)?.turn === current);
      if (recalled.reduce((n,r) => n + r.base64Chars,0) > ceiling * 1e6) {
        const originals = verifiedImages(index);
        for (const r of recalled) {
          const copy = index.copies.get(r.key)!;
          const im = index.images.find(v => v.id === copy.of);
          if (!im || im.turn == null || im.turn >= current || im.compacted ||
              (im.kind !== "generated" && !(reviewedResult && im.source === "upload")) ||
              copy.alias || !r.base64Chars || im.contentId !== r.contentId || im.mime !== r.mime ||
              im.base64Chars !== r.base64Chars || !im.replaceable || !fitsImageLine(im) ||
              Object.hasOwn(selection.pinned ?? {},im.key) || question.includes(im.id) ||
              (im.name && question.includes(im.name)) || !originals.available(im)) continue;
          copies.set(r.key,im.id);
          retiredRecalls++;
        }
      }
    }
    // Never suppress the first view of a result. A later assistant message
    // followed by a verified wait or archive receipt proves the view is past.
    const final = followup.at(-1), tool = followup.at(-2);
    const archive = typeof tool?.input === "string" && /\.zip\b|Compress-Archive|ZipFile\s*\(/i.test(tool.input);
    const textOnly = Array.isArray(final?.output) && final.output.length > 0 &&
      final.output.every((v: Json) => v.type === "input_text" && typeof v.text === "string");
    const verifiedPack = textOnly && typeof tool?.input === "string" &&
      /\b(?:pack|make_archive|Compress-Archive|ZipFile)\b/i.test(tool.input) &&
      final.output.some((part: Json) => /^verified\s+\d+\s*$/im.test(part.text));
    const waiting = textOnly && /^Script running with cell ID [^\s]+/m.test(final.output[0].text);
    const old = index.items.at(-1), recorded = index.items.at(-2);
    if (last && !compare && options.budget && options.budget.group !== "ws" && !index.readerDisabled &&
        textOnly && (waiting || archive || verifiedPack) && final.type === "custom_tool_call_output" &&
        !final.isError && (!final.status || final.status === "completed") &&
        tool?.type === "custom_tool_call" && tool.name === "exec" && tool.call_id &&
        tool.call_id === final.call_id && recorded?.call_id === tool.call_id && recorded.input === tool.input &&
        old?.call_id === tool.call_id && !old.isError && JSON.stringify(old.output) === JSON.stringify(final.output) &&
        (verifiedPack || followup.slice(0,-2).some((v: Json) => v.role === "assistant")) &&
        !followup.some((v: Json) => v.role === "user" || v.role === "developer") &&
        !requestImages.some(r => r.item > last.item)) {
      const originals = verifiedImages(index);
      for (const r of candidates) {
        const im = index.byKey.get(r.key)!;
        if (!Object.hasOwn(selection.pinned ?? {},r.key) && !index.copies.has(r.key) &&
            !question.includes(im.id) && !(im.name && question.includes(im.name)) && originals.available(im)) {
          leaveOut.add(r.key);
          generatedGate = waiting ? "reviewed-wait" : "reviewed-archive";
        }
      }
    }
    if ((reviewedPair || total > ceiling * 1_000_000) && candidates.length > retain) {
      const originals = verifiedImages(index);
      for (const r of candidates.slice(0,-retain)) {
        if (!reviewedPair && total <= ceiling * 1_000_000 * 2 / 3) break;
        if (typeof question === "string" && question.includes(index.byKey.get(r.key)!.id)) continue;
        if (Object.hasOwn(selection.pinned ?? {},r.key) || index.copies.has(r.key) ||
            !originals.available(index.byKey.get(r.key)!)) continue;
        leaveOut.add(r.key);
        total -= r.base64Chars;
      }
    }
  }

  // Trials run the real renderer from the same immutable source. Only the
  // final pass can approve HTTP ingress credit or change the outgoing input.
  let cuts = trial?.cuts;
  let earlier = trial?.earlier;
  if (primary && turnId && options.budget && !origin && !access && !options.replayUploads &&
      (requestImages.length >= 2 || index.requestTurn?.compactions?.length || index.earlierTurns) &&
      isUserThread(sessionMetaOf(sessionsDir,threadId))) {
    let last: { input: Json[]; proposed: ReadonlyMap<string,number>; changed: boolean; report: Json } | undefined;
    const budget = options.budget;
    earlier = earlierReplayNotes(index,selection,leaveOut,budget.dir);
    cuts = fitReplay(index, turnId, selection, json.input, requestImages, leaveOut, budget, proposed => {
      const candidate = { ...json };
      const result = renderIndexed(candidate, context,
        { featureAfterTools: options.featureAfterTools, folded:options.folded }, { cuts:proposed,limit:budget.limit,verify:options.checkOmissions,earlier });
      // Equal-sized alternatives can refer to entirely different actions.
      // Only the exact immutable trial can be reused for the final output.
      last = result.report.trialOversize ? undefined : { input: candidate.input, proposed, ...result };
      return { json: candidate, report: result.report };
    },folded);
    if (last && last.proposed === cuts && !options.checkOmissions) {
      json.input = last.input;
      return { changed: last.changed, report: last.report };
    }
  }
  if (cuts) for (const key of cuts.keys()) leaveOut.add(key);
  const temporary = new Set<string>();
  if (options.replayUploads?.size && primary && !access && !index.compaction && threadId === index.threadId) {
    const uploads = new Map<number, ImageRef[]>();
    for (const ref of requestImages) if (json.input[ref.item]?.role === "user") {
      if (!uploads.has(ref.item)) uploads.set(ref.item, []);
      uploads.get(ref.item)!.push(ref);
    }
    for (const [item, group] of uploads) {
      // No restoration, no splitting a message, no changing pins or copies.
      if (group.some(ref => {
        const im = index.byKey.get(ref.key);
        return !im || im.source !== "upload" || im.turn == null || im.turn >= current ||
          !ref.base64Chars || ref.source !== "upload" || im.mime !== ref.mime || im.contentId !== ref.contentId ||
          !leaveOut.has(ref.key) || copies.has(ref.key) || options.replayUploads!.get(ref.key) !== im.contentId;
      })) continue;
      if (group.length !== json.input[item].content.filter((p: Json) => p.type === "input_image").length) continue;
      for (const ref of group) {
        leaveOut.delete(ref.key);
        temporary.add(ref.key);
      }
    }
  }
  const triggers = primary && leaveOut.size && index.notes.size
    ? inTurnTriggers(index, selection.pinned ?? {}, batches) : undefined;
  const missing = triggers?.size || cuts?.size || earlier?.size ? lastMissingReply(index, json.input) : -1;
  const describe = (ref: ImageRef): Described | undefined => {
    const known = index.byKey.get(ref.key);
    if (known && known.contentId !== ref.contentId) return undefined;
    // v0.8: with what the model noted about it, for its placeholder.
    const trigger = triggers?.get(ref.key);
    const regular = trigger ? index.byKey.get(trigger)?.item : undefined;
    const pressure = cuts?.get(ref.key) ?? earlier?.get(ref.key);
    const at = Math.min(regular ?? Infinity, pressure ?? Infinity);
    const cutoff = Number.isFinite(at) && at > missing ? at : generated?.cutoffs.get(ref.key);
    const notes = known ? shownNotes(index, known, cutoff) : undefined;
    if (known) return { ...known, ...(notes ? { notes } : {}), ...(awaiting.has(known.key) ? { awaiting: true } : {}) };
    if (chosen && index.copies.get(ref.key)?.alias) return currentAlias(index, ref, current);
    const stored = selection.unchecked[ref.key];
    return stored ? { id: stored.id, name: ref.name, label: ref.label, kind: ref.kind, turn: null, width: ref.width, height: ref.height } : undefined;
  };
  const pixels = (ref: ImageRef) => {
    const known = index.byKey.get(ref.key);
    // A cached null also counts. Rereading a deferred JPEG for every comparison cannot produce a PNG hash.
    return known?.contentId === ref.contentId ? known.pixelSha256 : pixelHashOf(json.input, ref);
  };
  // A WS delta cannot insert instructions before an already sent tool call.
  // Use its append position even on HTTP, reconnects and later turns. The
  // separate generation experiment controls its own instruction anchors.
  const sharedInstructions = !!primary && !access;
  const featureAfterTools = options.featureAfterTools ?? sharedInstructions;
  // Decide from the first upload alone. Later batches, edits and changing
  // tool output must not move or replace the opening instructions.
  const opening = requestImages[0];
  const uploadBatch = !!primary && !index.compaction && opening?.source === "upload" &&
    json.input[opening.item]?.role === "user" && requestImages.length >= 4 &&
    requestImages.slice(0,4).every(r => r.item === opening.item && r.source === "upload" &&
      r.replaceable && r.base64Chars > 0 && index.byKey.get(r.key)?.contentId === r.contentId);
  // Keep legacy manual exclusions and their proven copies effective even
  // inside a mixed result. Never label the remaining frames individually.
  const protectedKeys = index.nativeVideoKeys;
  const editable = !selection.auto && protectedKeys
    ? requestImages.filter(r => !protectedKeys.has(r.key) || leaveOut.has(r.key) || copies.has(r.key))
    : requestImages;
  const rewritten = rewriteItems(json.input, describe, leaveOut, pixels, { lang: currentLang(), copies, features, featureAfterTools, uploadBatch,
    generated: generated && { anchors: generated.anchors,
      earlierTools: end => new Set(inTurnOut(index, current, selection.pinned ?? {}, () => batches(end))) },
    restoredBatch: generated?.restoredBatch,
    compactionMarker: index.compaction?.marker,
    ...(selection.auto ? { auto: { currentTurn: current, numberedScreens: primary, sharedInstructions, temporary } } : {}) },editable);
  const { report } = rewritten;
  const needed = features && index.compaction ?
    compactedImages(index, current, !!selection.auto, requestImages, report.replaced, leaveOut, folded) : null;
  if (needed?.resend.length || trial?.verify) {
    // Never materialize a pile of pinned pre-compaction images to learn
    // that their base64 alone is already over budget. Provisional HTTP/WS
    // history must also earn enough credit before any original is read.
    const resend = needed?.resend ?? [];
    const minimum = resend.reduce((n,r) => n + r.base64Chars, 0);
    if (trial) {
      if (minimum >= trial.limit) return { changed:false,report:{trialOversize:true} };
      // Audio savings can meet the replay target without earning enough
      // image credit. Keep looking even when no pins need to be restored.
      try { trial.verify?.(index, requestImages, report.replaced, resend, "trial"); }
      catch (e) {
        if (e instanceof BodyTooLarge) return { changed:false,report:{trialOversize:true} };
        throw e;
      }
    } else if (options.budget?.group === "ws" && minimum >= options.budget.limit)
      return { changed:false,report:{skipped:"full replay exceeds limit"} };
  }
  if (options.checkOmissions) options.checkOmissions(index,requestImages,
    primary && !origin && !access ? report.replaced : [],needed?.resend ?? []);
  let items = rewritten.items;
  // v0.10: after Codex compacted the task, the images its compaction did not keep (thread-index.ts), right after its
  // compaction item: pinned ones (in manual mode, checked ones) as originals, the others by ID.
  let compacted: Json | null = null;
  let manifest: Set<string> | undefined;
  if (needed) {
    const listed = needed.listed.map(image => describe(image)!).filter(Boolean);
    const originals = verifiedImages(index);
    const resend = needed.resend.flatMap((image) => {
      const data = originals.data(image);
      return data ? [{ image: describe(image)!, url: `data:${image.mime ?? "image/png"};base64,${data}` }] : [];
    });
    // Exclude every intended resend, even if its original is currently unavailable.
    const allowed = new Set(listed.map(image => image.id));
    for (const image of needed.resend) allowed.delete(image.id);
    const groups = selection.auto && !origin ? screenshotGroups(index, allowed,
      new Set(Object.values(selection.pinned ?? {}).map(pin => pin.id))).map(group => group.map(image => image.id)) : [];
    const added = addCodexCompacted(items, listed, resend, { lang: currentLang(), auto: !!selection.auto, groups, after: index.compaction?.marker });
    if (added.at !== null) {
      manifest = allowed;
      items = added.items;
      compacted = { at: added.at, listed: listed.length, resent: resend.map(({ image }) => image.id) };
    }
  }
  // Only a verified current user question may cause a clarification. Match
  // visible, already omitted uploads and never echo their notes into policy.
  let conflict: string[] = [];
  if (primary && !report.unknown && index.items && index.requestTurn && report.replaced.length + temporary.size + (manifest?.size ?? 0) >= 2) {
    const question = (item: Json) => item?.type === "message" && item.role === "user" &&
      Array.isArray(item.content) && item.content.length === 1 && item.content[0]?.type === "input_text" &&
      typeof item.content[0].text === "string" ? item.content[0].text as string : null;
    function lastUser(list: Json[]) {
      for (let i = list.length - 1; i >= 0; i--) if (list[i]?.role === "user") return i;
      return -1;
    }
    const at = lastUser(items);
    const prompt = question(items[at]);
    const last = lastUser(index.items);
    if (prompt && prompt.length <= 2048 && last >= index.requestTurn.start && question(index.items[last]) === prompt) {
      const visible = new Set(report.replaced.filter(r => r.mode === "plain").map(r => r.id));
      // Freeze evidence at the question. A correction or new tool result
      // later in its turn cannot insert a new instruction before the question.
      const candidates = index.images.flatMap(im => {
        if ((!visible.has(im.id) && !manifest?.has(im.id) && !temporary.has(im.key)) || im.source !== "upload" ||
            im.item >= last || im.turn == null || im.turn >= current) return [];
        const note = index.compaction && im.item < index.compaction.before
          ? index.compaction.notes.get(im.id)?.line : notesBy(index.notes.get(im.id), null, last)?.line;
        const digest = im.pixelSha256 ? im.width + "x" + im.height + ":" + im.pixelSha256 : im.contentId;
        return note ? [{id: im.id, digest, note}] : [];
      });
      conflict = ambiguousRevisions(prompt, candidates);
      if (conflict.length) {
        items.splice(at, 0, { type: "message", role: "developer", content: [
          {type: "input_text", text: revisionQuestion(conflict, currentLang())},
        ] });
      }
    }
  }
  // Count only decisions that actually reached the wire. An unused copy
  // may have forced the corresponding original back into this request.
  let archivedImages = 0;
  if (history?.ids.size) {
    const replaced = new Set(report.replaced.map(entry => entry.id));
    const restored = new Set(compacted?.resent);
    for (const id of history.ids)
      if (manifest?.has(id) || (replaced.has(id) && !restored.has(id))) archivedImages++;
  }
  // For large attachments, keep the first view full resolution. Only the
  // outbound replay can use smaller previews after a recorded assistant step.
  let previewsSent = 0;
  if (primary && options.budget && options.budget.group !== "ws" && !origin && !access &&
      !json.previous_response_id && !index.compaction && !index.readerDisabled && index.items &&
      !report.unknown && replayOwner()) {
    const refs = requestImages.filter(r => r.source === "upload" && index.byKey.get(r.key)?.turn === current);
    const total = refs.reduce((n,r) => n+r.base64Chars,0);
    const clipboard = refs.length === 1 && /^codex-clipboard-.*\.png$/i.test(index.byKey.get(refs[0].key)?.name ?? "");
    if (total >= 3e6) {
      const asText = (v: Json) => Array.isArray(v.content)
        ? v.content.map((part: Json) => part.text ?? "").join(" ").replace(/<image [^>]*>/gi,"").split("## My request:").at(-1) ?? ""
        : typeof v.content === "string" ? v.content : "";
      const prompt = json.input.slice(refs[0].item).filter((v: Json) => v.role === "user")
        .map(asText).filter((text: string) => !text.startsWith("# AGENTS.md instructions")).join(" ");
      const requireFull = /CAM_KEEP_ALL|原图|对比|比较|逐张|细节|像素|截图|文字|精读|高清|识别字|读图|放大|compare|pixel|detail|full.resolution|OCR|transcrib|zoom/i.test(prompt);
      if (!requireFull) {
        const originals = verifiedImages(index);
        const eligible = new Map(refs.filter(ref => {
          const at = ref.item;
          if (json.input[at]?.role !== "user" || !Array.isArray(json.input[at].content)) return false;
          const tail = json.input.slice(at+1);
          // A new attachment must receive its own first view. A text follow-up
          // must not reset previously reviewed attachments in the same turn.
          const response = tail.findIndex((v: Json) => v.role === "assistant" ||
            v.type === "custom_tool_call" || v.type === "function_call");
          return response >= 0 && tail.slice(response+1).some((v: Json) =>
            v.type === "custom_tool_call_output" || v.type === "function_call_output" || v.role === "user");
        }).map(r => [r.key,r]));
        // Interrupted turns can keep generated results inline until a feature
        // note is written. Preserve their first view, then preview only verified
        // earlier results when a large upload group has already been reviewed.
        if (eligible.size && total >= 12e6) {
          for (const ref of requestImages) {
            if (awaiting.has(ref.key) && ref.kind === "generated" && ref.item < refs[0].item &&
                !index.copies.has(ref.key)) eligible.set(ref.key,ref);
          }
        }
        const side = clipboard ? 1440 : total >= 32e6 ? 768 : total >= 12e6 ? 896 : 1152;
        const replacedItems = new Set<number>();
        for (const r of findImages(items)) {
          const ref = eligible.get(r.key);
          if (!ref || ref.contentId !== r.contentId || r.part === null || r.mime !== "image/png" || !r.base64Chars) continue;
          const field = r.source === "upload" && items[r.item].role === "user" ? "content" :
            awaiting.has(ref.key) && ref.kind === "generated" ? "output" : null;
          if (!field || !Array.isArray(items[r.item][field])) continue;
          const im = index.byKey.get(ref.key);
          if (!im || im.contentId !== r.contentId || im.mime !== r.mime || im.compacted ||
              !im.replaceable || Object.hasOwn(selection.pinned ?? {},im.key) ||
              prompt.includes(im.id) || (im.name && prompt.includes(im.name)) || !originals.available(im)) continue;
          const part = items[r.item][field][r.part];
          if (typeof part.image_url !== "string" || !part.image_url.startsWith("data:image/png;base64,")) continue;
          const small = pngThumbnail(part.image_url.slice(22),side);
          if (!small || small.length >= part.image_url.length * 0.8) continue;
          if (!previewsSent) items = items.slice();
          if (!replacedItems.has(r.item)) {
            items[r.item] = {...items[r.item],[field]:items[r.item][field].slice()};
            replacedItems.add(r.item);
          }
          items[r.item][field][r.part] = {...part,image_url:small};
          previewsSent++;
        }
      }
    }
  }
  const summary: Json = {
    images: report.images,
    generatedPolicy: "sequential-v9",
    previewsSent,
    generatedGate,
    retiredRecalls,
    retiredUploads,
    replaced: report.replaced.map(({ key: _key, ...rest }) => rest),
    locked: report.locked,
    sentImageHashes: previewsSent ? findImages(items).map(r => r.contentId.slice(0,16)) : report.sentContentIds.map((id) => id.slice(0, 16)),
    ...(selection.auto ? { auto: true } : {}),
    ...(cuts?.size ? { replayOmitted: cuts.size } : {}),
    ...(archivedImages ? { archivedImages } : {}),
    ...(uploadBatch ? { uploadBatch: true } : {}),
    ...(conflict.length ? { revisionConflict: conflict } : {}),
    ...(report.copies.length ? { copies: report.copies } : {}),
    ...(origin ? { sideChatOf: origin } : {}),
    ...(report.featureAt !== undefined ? { featureAt: report.featureAt, labeled: report.labeled ?? 0 } : {}),
    ...(report.unknown ? { unknown: report.unknown } : {}),
    ...(compacted ? { compacted } : {}),
  };
  const changed = !!(previewsSent || report.replaced.length || report.copies.length || report.featureAt !== undefined || compacted);
  if (changed) json.input = items;
  return { changed, report: summary };
}
