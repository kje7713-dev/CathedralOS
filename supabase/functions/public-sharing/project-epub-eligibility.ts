import {
  canonicalPublicSharingProse,
  checkPublicSharingEligibility,
  PUBLIC_SHARING_RESTRICTION_REASON,
  type PublicSharingEligibility,
  sha256Hex,
} from "../_shared/public-sharing-eligibility.ts";
import {
  renderInlineMarkupXhtml,
  splitParagraphs,
} from "../export-epub/_paragraphs.ts";

const MISSING = "public_sharing_eligibility_missing";
type Verdict = { ok: true } | { ok: false; reason: string; sectionIDs: string[] };
type Embedding = {
  id: string;
  outline_section_id: string;
  generation_output_id: string | null;
  raw_text: string;
  public_sharing_eligible: boolean | null;
  public_sharing_checked_content_hash: string | null;
};
type Chapter = { path: string; paragraphs: string[] };
type Review = { id: string; text: string; row?: Embedding };

function missing(sectionIDs: string[]): Verdict {
  return { ok: false, reason: MISSING, sectionIDs };
}

// The server's EPUB writer escapes model text and emits only h1/h2/p blocks
// with optional inline strong markup. Inspect the immutable export rather
// than treating the latest snapshot or memory as the text being published.
export function readChapterParagraphs(path: string, xhtml: string): Chapter {
  const body = xhtml.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)?.[1];
  if (!body) throw new Error("Missing EPUB chapter body");
  const blocks = /<(h1|h2|p)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi;
  const paragraphs: string[] = [];
  let offset = 0;
  for (const match of body.matchAll(blocks)) {
    if (body.slice(offset, match.index).trim()) {
      throw new Error("Unexpected EPUB chapter markup");
    }
    if (match[1].toLowerCase() === "p") paragraphs.push(match[2]);
    offset = match.index! + match[0].length;
  }
  if (body.slice(offset).trim() || !paragraphs.length) {
    throw new Error("Unrecognized or empty EPUB chapter");
  }
  return { path, paragraphs };
}

function exportedText(paragraphs: string[]): string {
  const entities: Record<string, string> = {
    amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
  };
  return paragraphs.map((paragraph) =>
    paragraph.replace(/<\/?strong>/g, "").replace(
      /&(amp|lt|gt|quot|apos);/g, (_, entity: string) => entities[entity],
    )
  ).join("\n\n");
}

export async function reviewProjectEpubEligibility(
  adminClient: any,
  snapshotProjectID: string,
  chapters: Chapter[],
  openaiKey: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<Verdict> {
  if (!chapters.length) return missing([]);
  const { data: snapshot, error: snapshotError } = await adminClient
    .from("project_snapshots").select("snapshot_json")
    .eq("id", snapshotProjectID).maybeSingle();
  if (snapshotError) throw new Error(snapshotError.message);
  const outlines = Array.isArray(snapshot?.snapshot_json?.outlines)
    ? snapshot.snapshot_json.outlines : [];
  const ids: string[] = [...new Set<string>(
    outlines.flatMap((outline: any) =>
      Array.isArray(outline.sections)
        ? outline.sections.map((section: any) => String(section.id ?? ""))
        : []
    ).filter(Boolean),
  )];
  let rows: Embedding[] = [];
  if (ids.length) {
    const { data, error } = await adminClient.from("section_embeddings")
      .select("id, outline_section_id, generation_output_id, raw_text, public_sharing_eligible, public_sharing_checked_content_hash")
      .in("outline_section_id", ids);
    if (error) throw new Error(error.message);
    rows = data ?? [];
  }

  // A cached section is reusable only when all its rendered paragraphs
  // occur verbatim in the exported chapter. A historical EPUB or a deleted,
  // changed or unembedded section may differ from the current memory.
  const candidates = new Map<string, { paragraphs: string[]; row: Embedding }[]>();
  for (const row of rows) {
    const paragraphs = splitParagraphs(canonicalPublicSharingProse(row.raw_text))
      .map(renderInlineMarkupXhtml);
    if (!paragraphs.length) continue;
    const bucket = candidates.get(paragraphs[0]) ?? [];
    bucket.push({ paragraphs, row });
    candidates.set(paragraphs[0], bucket);
  }
  for (const bucket of candidates.values()) {
    bucket.sort((a, b) => b.paragraphs.length - a.paragraphs.length);
  }
  const reviews: Review[] = [];
  for (const chapter of chapters) {
    const unmatched: string[] = [];
    const flush = () => {
      if (unmatched.length) {
        reviews.push({ id: chapter.path, text: exportedText(unmatched) });
        unmatched.length = 0;
      }
    };
    for (let i = 0; i < chapter.paragraphs.length;) {
      const match = candidates.get(chapter.paragraphs[i])?.find(({ paragraphs }) =>
        paragraphs.every((p, j) => p === chapter.paragraphs[i + j])
      );
      if (!match) {
        unmatched.push(chapter.paragraphs[i++]);
        continue;
      }
      flush();
      reviews.push({
        id: match.row.outline_section_id,
        text: canonicalPublicSharingProse(match.row.raw_text),
        row: match.row,
      });
      i += match.paragraphs.length;
    }
    flush();
  }

  const restricted = new Set<string>();
  const pending: Review[] = [];
  for (const review of reviews) {
    const hash = await sha256Hex(review.text);
    if (review.row?.public_sharing_checked_content_hash === hash &&
        typeof review.row.public_sharing_eligible === "boolean") {
      if (!review.row.public_sharing_eligible) restricted.add(review.id);
    } else {
      pending.push(review);
    }
  }
  if (restricted.size) {
    return { ok: false, reason: PUBLIC_SHARING_RESTRICTION_REASON, sectionIDs: [...restricted] };
  }

  // This timeout applies only to publication, not prose or memory. Bound the
  // whole recovery attempt, retain successful checks, and retry transient
  // provider failures once. A missing verdict must never become approval.
  const deadline = AbortSignal.timeout(80_000);
  const unavailable = new Set<string>();
  let cursor = 0;
  const worker = async () => {
    while (cursor < pending.length) {
      const review = pending[cursor++];
      let result: PublicSharingEligibility | undefined;
      if (openaiKey && review.text && !deadline.aborted) {
        for (let attempt = 0; attempt < 2 && !deadline.aborted; attempt++) {
          try {
            result = await checkPublicSharingEligibility(
              review.text, openaiKey,
              (input, init) => fetchImpl(input, {
                ...init,
                signal: AbortSignal.any([deadline, AbortSignal.timeout(20_000)]),
              }),
            );
            break;
          } catch (error) {
            console.error("[public-sharing] EPUB moderation attempt failed:", error);
            if (/moderation request failed: 4(?!08|29)/.test(String(error))) break;
          }
        }
      }
      if (!result) {
        unavailable.add(review.id);
        continue;
      }
      if (review.row) {
        // Do not touch RAG data, and do not stamp a newly replaced embedding.
        // Old EPUB text without a matching row is checked directly, not
        // written into the current section's memory.
        let update = adminClient.from("section_embeddings").update({
          public_sharing_eligible: result.eligible,
          public_sharing_checked_content_hash: result.contentHash,
          public_sharing_checked_at: result.checkedAt,
          public_sharing_restriction_reason: result.restrictionReason,
        }).eq("id", review.row.id);
        update = review.row.generation_output_id
          ? update.eq("generation_output_id", review.row.generation_output_id)
          : update.is("generation_output_id", null);
        const { error } = await update;
        if (error) {
          console.error("[public-sharing] EPUB eligibility cache write failed:", error.message);
          unavailable.add(review.id);
        }
      }
      if (!result.eligible) restricted.add(review.id);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, pending.length) }, worker));
  if (restricted.size) {
    return { ok: false, reason: PUBLIC_SHARING_RESTRICTION_REASON, sectionIDs: [...restricted] };
  }
  if (unavailable.size) return missing([...unavailable]);
  return { ok: true };
}
