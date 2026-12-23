import { get } from 'svelte/store';
import { session } from './auth/session';
import { TID } from '@atproto/common-web';
import {
  ENTRY_COLLECTIONS,
  IDS,
  LIKE_COLLECTIONS,
  collectionOf,
  type TriLinesEntry,
  type TriLinesLine,
  type TriLinesLike
} from './types';
import { Agent, RichText, type BlobRef } from '@atproto/api';
import { t, locale } from './i18n';
import { getAppOrigin } from './config';

// Helper to extract timestamp from TID rkey
// Using official library for reliability.
function timestampFromRkey(rkey: string): string {
  try {
    const tid = TID.fromStr(rkey);
    const micros = tid.timestamp();
    return new Date(micros / 1000).toISOString();
  } catch (e) {
    return new Date().toISOString();
  }
}


// HUB_URI is the target for Global Feed aggregation via Constellation.
// We link to the Developer's Profile Record (or a system DID) to ensure it's indexed.
const HUB_URI = 'at://did:plc:uixgxpiqf4i63p6rgpu7ytmx/app.bsky.actor.profile/self';

// Helper to get agent or throw
function getAgent(): Agent {
  const s = get(session);
  if (!s.agent) throw new Error('Not authenticated');
  return s.agent;
}

export async function uploadImage(blob: Blob): Promise<BlobRef> {
  const agent = getAgent();
  let blobToUpload = blob;

  // Bluesky (AT Protocol) has a 1MB limit for blobs.
  // We use 950KB as a safe threshold.
  if (blob.size > 950000) {
    console.log(`Image size ${blob.size} exceeds limit, compressing...`);
    try {
      // dynamic import to avoid SSR issues if this file is imported on server, 
      // though bsky.ts seems client-heavy. But browser-image-compression is browser only.
      const imageCompression = (await import('browser-image-compression')).default;

      const imageFile = new File([blob], "image.png", { type: blob.type });
      const options = {
        maxSizeMB: 0.9,
        maxWidthOrHeight: 2048,
        useWebWorker: true,
        fileType: blob.type as string
      };
      blobToUpload = await imageCompression(imageFile, options);
      console.log(`Compressed image size: ${blobToUpload.size}`);
    } catch (e) {
      console.error("Image compression failed, proceeding with original", e);
    }
  }

  const { data } = await agent.uploadBlob(blobToUpload, { encoding: blobToUpload.type });
  return data.blob;
}

function getImageDims(blob: Blob): Promise<{ width: number; height: number }> {
  return new Promise((resolve) => {
    const img = new Image();
    const url = URL.createObjectURL(blob);
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve({ width: img.naturalWidth, height: img.naturalHeight });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve({ width: 0, height: 0 });
    };
    img.src = url;
  });
}

export type ShareTarget = 'bluesky';

// Builds the share post text with a link facet pointing to the entry page.
async function buildShareText(agent: Agent, lines: { text: string }[], did: string, rkey: string) {
  const rawSummary = lines.map(l => l.text).join('\n');
  const summary = rawSummary.length > 200
    ? rawSummary.substring(0, 200) + '...'
    : rawSummary;

  // Get localized template
  const template = get(t)('share.template');
  const entryUrl = `${getAppOrigin()}/entry/${did}/${rkey}`;

  const linkLabel = "📓TriLinesAtで見る";

  // Construct text components
  const part1 = `${template}\n\n${summary}\n\n`;
  const part2 = linkLabel;
  const part3 = `\n\n#TriLinesAt`;

  const rt = new RichText({ text: part1 + part2 + part3 });
  await rt.detectFacets(agent);

  // Create custom link facet
  const encoder = new TextEncoder();
  const byteStart = encoder.encode(part1).byteLength;
  const byteEnd = byteStart + encoder.encode(part2).byteLength;

  const linkFacet = {
    index: {
      byteStart,
      byteEnd
    },
    features: [{
      $type: 'app.bsky.richtext.facet#link',
      uri: entryUrl
    }]
  };

  // Add to facets (ensure array exists)
  if (!rt.facets) rt.facets = [];
  rt.facets.push(linkFacet);

  return { text: rt.text, facets: rt.facets };
}

/**
 * Creates a diary entry as com.suibari.trilinesat.diary.
 * TriLinesAt no longer publishes entries to Nagi: Nagi shows only entries marked shareToNagi,
 * and only Nagi itself sets that mark (after its own sign-in and terms consent).
 * Edits keep an existing mark (updateDiaryLines spreads the current record).
 * The legacy blue.trilinesat.diary is never written.
 */
export async function createDiary(
  lines: { text: string; image?: Blob; alt?: string }[],
  share: { bluesky: boolean }
) {
  const agent = getAgent();
  const sessionDid = get(session).did!;

  // 1. Upload images
  const processedLines: TriLinesLine[] = [];

  // app.bsky.embed.images#image structure
  interface EmbedImage {
    image: BlobRef;
    alt: string;
    aspectRatio?: { width: number; height: number };
  }
  const embedImages: EmbedImage[] = [];

  for (const line of lines) {
    let imageBlob: BlobRef | undefined;
    const alt = line.alt?.trim() || undefined;
    if (line.image) {
      const [uploaded, dims] = await Promise.all([
        uploadImage(line.image),
        getImageDims(line.image)
      ]);
      imageBlob = uploaded;

      const embedImage: EmbedImage = {
        image: imageBlob,
        alt: alt ?? (line.text.slice(0, 300) || "Diary Image")
      };
      if (dims.width > 0 && dims.height > 0) {
        embedImage.aspectRatio = dims;
      }
      embedImages.push(embedImage);
    }
    processedLines.push({
      text: line.text,
      ...(imageBlob ? { image: imageBlob, ...(alt ? { alt } : {}) } : {}),
    });
  }

  const createdAt = new Date().toISOString();
  const langs = [get(locale)];

  // 2. Initial Create of Custom Record (to get URI/Rkey)
  const initialRecord: Record<string, unknown> = {
    $type: IDS.TriLinesEntry,
    lines: processedLines,
    langs,
    createdAt,
    hubRef: HUB_URI,
  };

  const { data: entryData } = await agent.api.com.atproto.repo.createRecord({
    repo: sessionDid,
    collection: IDS.TriLinesEntry,
    record: initialRecord,
  });

  const entryUri = entryData.uri;
  const entryCid = entryData.cid;
  const rkey = entryUri.split('/').pop();

  if (!rkey) throw new Error("Failed to generate rkey");

  const shareErrors: ShareTarget[] = [];
  let linkError = false;
  if (!share.bluesky) {
    return { entry: entryData, shareErrors, linkError };
  }

  // 3. Share to Bluesky if requested
  let sharedPost: { uri: string; cid: string };
  try {
    const shareText = await buildShareText(agent, lines, sessionDid, rkey);
    const images = embedImages.slice(0, 4);
    const res = await agent.api.com.atproto.repo.createRecord({
      repo: sessionDid,
      collection: 'app.bsky.feed.post',
      record: {
        $type: 'app.bsky.feed.post',
        text: shareText.text,
        facets: shareText.facets,
        createdAt,
        langs,
        embed: images.length > 0 ? { $type: 'app.bsky.embed.images', images } : undefined
      },
    });
    sharedPost = { uri: res.data.uri, cid: res.data.cid };
  } catch (e) {
    console.warn("Failed to share to Bluesky", e);
    shareErrors.push('bluesky');
    return { entry: entryData, shareErrors, linkError };
  }

  // 4. Update the Custom Record with the shared post ref
  try {
    await agent.api.com.atproto.repo.putRecord({
      repo: sessionDid,
      collection: IDS.TriLinesEntry,
      rkey: rkey,
      record: { ...initialRecord, sharedPost },
      swapRecord: entryCid // optimistic concurrency control
    });
  } catch (e) {
    // The post exists but the entry won't link to it. Not fatal for the diary itself.
    console.warn("Failed to update record with shared post refs", e);
    linkError = true;
  }

  return { entry: entryData, shareErrors, linkError };
}

export async function deleteRecord(uri: string) {
  const agent = getAgent();
  const sessionDid = get(session).did;

  if (!sessionDid) throw new Error("Not authenticated");

  // Parse URI to get collection and rkey
  // at://did/collection/rkey
  const parts = uri.split('/');
  const rkey = parts.pop();
  const collection = parts.pop();
  const repo = parts.pop();

  if (!repo || !collection || !rkey) throw new Error("Invalid URI");
  if (repo !== sessionDid) throw new Error("Cannot delete other user's post");

  await agent.api.com.atproto.repo.deleteRecord({
    repo,
    collection,
    rkey
  });
}

export class StaleDiaryEditError extends Error {}

// Rewrite the line texts of the diary version shown in the editor.
export async function updateDiaryLines(uri: string, expectedCid: string, texts: string[]) {
  const agent = getAgent();
  const sessionDid = get(session).did;

  if (!sessionDid) throw new Error("Not authenticated");

  const parts = uri.split('/');
  const rkey = parts.pop();
  const collection = parts.pop();
  const repo = parts.pop();

  if (!repo || !collection || !rkey) throw new Error("Invalid URI");
  if (repo !== sessionDid) throw new Error("Cannot edit other user's post");

  const { data: current } = await agent.api.com.atproto.repo.getRecord({ repo, collection, rkey });
  if (!expectedCid || current.cid !== expectedCid) throw new StaleDiaryEditError();
  const record = current.value as any;
  const lines: TriLinesLine[] = record.lines.map((line: TriLinesLine, i: number) => ({
    ...line,
    text: texts[i] ?? line.text,
  }));

  const { data } = await agent.api.com.atproto.repo.putRecord({
    repo,
    collection,
    rkey,
    record: { ...record, lines },
    swapRecord: expectedCid
  });

  return { cid: data.cid, lines };
}

// Helper to get PDS endpoint
export async function getPds(did: string): Promise<string> {
  if (did.startsWith("did:plc:")) {
    const res = await fetch(`https://plc.directory/${did}`);
    if (!res.ok) throw new Error(`Failed to fetch PLC document: ${res.statusText}`);
    const doc = await res.json();
    const service = doc.service?.findLast((s: any) => s.type === "AtprotoPersonalDataServer");
    if (!service?.serviceEndpoint) throw new Error("PDS not found");
    return service.serviceEndpoint;
  } else if (did.startsWith("did:web:")) {
    const domain = did.replace('did:web:', '');
    const res = await fetch(`https://${domain}/.well-known/did.json`);
    if (!res.ok) throw new Error(`Failed to fetch DID document: ${res.statusText}`);
    const doc = await res.json();
    const service = doc.service?.findLast((s: any) => s.type === "AtprotoPersonalDataServer");
    if (!service?.serviceEndpoint) throw new Error("PDS not found");
    return service.serviceEndpoint;
  }
  throw new Error("Unsupported DID method");
}

export async function getEntries(did: string) {
  let agent = getAgent();

  // If getting someone else's entries, we might need their PDS
  // Optimization: If DID matches session DID, use existing authed agent (already on correct PDS)
  const sessionDid = get(session).did;

  if (did !== sessionDid) {
    // Only resolve PDS if it's NOT the current user
    try {
      let pds = pdsCache.get(did);
      if (!pds) {
        pds = await getPds(did);
        pdsCache.set(did, pds);
      }

      if (pds) {
        // Check if current agent is already on this PDS? (Assuming bsky.social default)
        // Actually, just creating a new unauthed agent for public read is fine for OTHER users.
        agent = new Agent(pds);
      }
    } catch (e) {
      console.warn('Failed to resolve PDS, trying default agent', e);
    }
  }

  // New and legacy (read-only) collections are listed together and merged by date.
  const perCollection = await Promise.all(
    ENTRY_COLLECTIONS.map(async (collection) => {
      const records: any[] = [];
      let cursor: string | undefined;
      do {
        const { data } = await agent.api.com.atproto.repo.listRecords({
          repo: did,
          collection,
          limit: 100,
          cursor: cursor
        });
        records.push(...data.records);
        cursor = data.cursor;
      } while (cursor);
      return records;
    })
  );

  return mergeEntriesByDate(
    perCollection.flat().map((r: any) => ({
      ...r.value,
      uri: r.uri,
      cid: r.cid,
      authorDid: did // Don't trust authorDid in the record body
    }))
  );
}

/** Newest first. Entries without a valid createdAt sink to the bottom. */
export function mergeEntriesByDate<T extends { createdAt?: string }>(entries: T[]): T[] {
  const time = (entry: T) => {
    const value = entry.createdAt ? Date.parse(entry.createdAt) : NaN;
    return Number.isFinite(value) ? value : -Infinity;
  };
  return [...entries].sort((a, b) => time(b) - time(a));
}

/**
 * Reads one entry by rkey. Entry URLs (/entry/{did}/{rkey}) don't carry the NSID, so the new
 * collection is tried first and the legacy one after.
 */
export async function getEntryRecord(agent: Agent, did: string, rkey: string) {
  let lastError: unknown;
  for (const collection of ENTRY_COLLECTIONS) {
    try {
      const { data } = await agent.api.com.atproto.repo.getRecord({ repo: did, collection, rkey });
      return data;
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError;
}

// HUB_URI is the target for Global Feed aggregation via Constellation.
// We link to the Developer's Profile Record to ensure it's indexed as a valid backlink.

// Module-level PDS cache to persist across calls
const pdsCache = new Map<string, string>();

// Helper to limit concurrency
async function limitConcurrency<T>(items: any[], limit: number, fn: (item: any) => Promise<T>): Promise<T[]> {
  const results: T[] = [];
  const executing: Promise<void>[] = [];

  for (const item of items) {
    const p = fn(item).then(res => {
      results.push(res);
    });
    executing.push(p);

    // Clean up finished promises
    const clean = () => {
      const idx = executing.indexOf(p);
      if (idx !== -1) executing.splice(idx, 1);
    }
    p.then(clean).catch(clean);

    if (executing.length >= limit) {
      await Promise.race(executing);
    }
  }
  await Promise.all(executing);
  return results;
}

/**
 * Hub backlinks come from Constellation, which filters by a single collection, so the new and
 * legacy NSIDs are queried separately and share one cursor: a JSON object of per-collection
 * cursors (null once a collection is exhausted).
 */
type HubCursor = Record<string, string | null>;

export function parseHubCursor(cursor?: string): HubCursor | undefined {
  if (!cursor) return undefined;
  try {
    const parsed = JSON.parse(cursor);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    // A plain cursor from before the NSID migration belongs to the legacy collection.
  }
  return { [IDS.TriLinesEntry]: null, [IDS.LegacyTriLinesEntry]: cursor };
}

async function fetchHubLinks(collection: string, cursor: string | undefined, limit: number) {
  const url = new URL('https://constellation.microcosm.blue/links');
  url.searchParams.set('target', HUB_URI);
  url.searchParams.set('collection', collection);
  url.searchParams.set('path', '.hubRef');
  url.searchParams.set('limit', limit.toString());
  if (cursor) url.searchParams.set('cursor', cursor);
  const res = await fetch(url.toString());
  if (!res.ok) throw new Error('Constellation feed fetch failed');
  const data = await res.json();
  const rawLinks: any[] = Array.isArray(data) ? data : (data.linking_records || data.links || []);
  const nextCursor: string | undefined = !Array.isArray(data) ? data.cursor || undefined : undefined;
  // Constellation may omit the collection on each link; keep it so URIs resolve to the right NSID.
  return {
    links: rawLinks.map((link) => ({ collection, ...link })),
    cursor: nextCursor,
  };
}

export async function fetchHubLinksAll(cursor: string | undefined, limit: number) {
  const state = parseHubCursor(cursor);
  const pages = await Promise.all(
    ENTRY_COLLECTIONS.map(async (collection) => {
      // The first page reads every collection; later pages only continue unfinished ones.
      if (state && !state[collection]) return { collection, links: [] as any[], cursor: undefined };
      const page = await fetchHubLinks(collection, state?.[collection] ?? undefined, limit);
      return { collection, ...page };
    })
  );
  const next: HubCursor = Object.fromEntries(pages.map((p) => [p.collection, p.cursor ?? null]));
  const hasMore = Object.values(next).some(Boolean);
  return {
    links: pages.flatMap((p) => p.links),
    cursor: hasMore ? JSON.stringify(next) : undefined,
  };
}

export async function getGlobalFeed(cursor?: string, limit = 50) {
  try {
    const { links: rawLinks, cursor: nextCursor } = await fetchHubLinksAll(cursor, limit);

    // Use concurrency limited processing
    const entries = await limitConcurrency(rawLinks, 30, async (item: any) => {
      try {
        // Normalize fields (Constellation varies between 'author'/'did' and 'uri'/'rkey')
        let did = item.author || item.did;
        const collection = item.collection || IDS.TriLinesEntry;
        const rkey = item.rkey || item.uri?.split('/').pop();

        // Ensure DID is a DID, not a handle
        if (did && !did.startsWith('did:')) {
          // Try to resolve handle
          try {
            // We can use the public agent for resolution if needed, 
            // but Constellation usually sends DIDs.
            // If we really got a handle, we must resolve it to get a canonical URI.
            const ag = new Agent('https://public.api.bsky.app'); // or bsky.social
            const { data } = await ag.resolveHandle({ handle: did });
            did = data.did;
          } catch {
            // if fail, keep as is (might fail later)
            console.warn(`Failed to resolve handle ${did} to DID`);
          }
        }

        const uri = item.uri || `at://${did}/${collection}/${rkey}`;

        // If we have the full value, use it
        if (item.value) {
          return {
            ...item.value,
            uri,
            cid: item.cid,
            authorDid: did,
          };
        }

        // Otherwise, we MUST fetch it from a PDS
        // Check cache first
        let pds = pdsCache.get(did);
        if (!pds) {
          try {
            pds = await getPds(did);
            pdsCache.set(did, pds);
          } catch {
            pds = 'https://bsky.social'; // Fallback
            // Don't cache fallback errors forever, but maybe for this session it's fine
          }
        }

        const pdsAgent = new Agent(pds);
        const { data: record } = await pdsAgent.api.com.atproto.repo.getRecord({
          repo: did,
          collection: collection,
          rkey: rkey,
        });

        return {
          ...record.value,
          uri: record.uri,
          cid: record.cid,
          authorDid: did,
        };
      } catch (e) {
        // console.warn("Failed to resolve global entry", e);
        return null;
      }
    });

    // Filter out failed resolutions and sort
    const posts = entries.filter(Boolean) as any[];
    posts.sort((a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    return { posts, cursor: nextCursor };
  } catch (e) {
    console.warn("Global feed fetch failed", e);
    return { posts: [], cursor: undefined };
  }
}

// Helper to get raw Constellation links without resolving records
async function getGlobalFeedLinks(cursor?: string, limit = 50) {
  try {
    return await fetchHubLinksAll(cursor, limit);
  } catch (e) {
    console.warn("Global feed links fetch failed", e);
    return { links: [] as any[], cursor: undefined };
  }
}

export async function getAllEntriesForRanking() {
  // 1. Fetch all links from Constellation first
  const MAX_ITEMS = 10000;
  let allLinks: any[] = [];
  let cursor: string | undefined = undefined;
  let loops = 0;
  // API limit is 100. To get 10k items, we need 100 loops.
  // This might take some time (e.g. 10-20s).
  const MAX_LOOPS = 100;

  do {
    // Fetch raw links only (fast)
    const { links, cursor: nextCursor } = await getGlobalFeedLinks(cursor, 100);
    if (links.length === 0) break;

    allLinks = [...allLinks, ...links];
    cursor = nextCursor;
    loops++;

    if (allLinks.length >= MAX_ITEMS) break;
  } while (cursor && loops < MAX_LOOPS);

  // 2. Convert to Ranking Entries directly (Zero Fetch)
  const entries = allLinks.map((link) => {
    const did = link.author || link.did;
    const rkey = link.rkey || link.uri?.split('/').pop();
    const uri = link.uri || `at://${did}/${link.collection || IDS.TriLinesEntry}/${rkey}`;
    const cid = link.cid || 'unknown'; // CID is not critical for ranking (createdAt is)

    // Optimization: Infer createdAt from rkey
    let createdAt: any = new Date().toISOString();
    try {
      if (rkey) {
        createdAt = timestampFromRkey(rkey);
      }
    } catch (e) {
      // Fallback to now or ignore. 
      // If we can't parse TID, it might be a custom rkey. 
      // Ideally we would fetch, but "SKIP PDS FETCHING ENTIRELY" is the goal.
      // We accept inaccurate date for custom rkeys (very rare in this app).
    }

    return {
      uri,
      cid,
      authorDid: did,
      lines: [], // Not needed for ranking
      createdAt: createdAt as any,
      // sharedPost? hubRef? Not needed for ranking logic
    };
  });

  // 3. Filter invalid dates if necessary, or just sort.
  // Some createdAts might be "now" if failed parse, which pushes them to top.
  // That's acceptable for "unknown" vs crashing or slow fetch.

  // Sort by createdAt descending
  entries.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  return entries;
}

// Helper to get profiles (ensures agent is available)
export async function getProfiles(actors: string[]) {
  // Use public agent to avoid 403 with minimal permissions
  const agent = new Agent('https://public.api.bsky.app');

  const chunks = [];
  for (let i = 0; i < actors.length; i += 25) {
    chunks.push(actors.slice(i, i + 25));
  }

  const results = await Promise.all(chunks.map(async (chunk) => {
    try {
      const { data } = await agent.app.bsky.actor.getProfiles({
        actors: chunk,
      });
      return data.profiles;
    } catch (e) {
      console.warn("Failed to fetch profile chunk", chunk, e);
      return [];
    }
  }));

  const allProfiles = results.flat();

  return allProfiles.reduce((acc, p) => {
    acc[p.did] = p;
    return acc;
  }, {} as Record<string, any>);
}

export async function getFollows(did: string) {
  const agent = new Agent('https://api.bsky.app');
  let follows: any[] = [];
  let cursor: string | undefined;

  // Limit to 2000 users (20 loops * 100 limit)
  for (let i = 0; i < 20; i++) {
    const { data } = await agent.app.bsky.graph.getFollows({
      actor: did,
      limit: 100, // Max allowed per request
      cursor: cursor,
    });

    follows = [...follows, ...data.follows];
    cursor = data.cursor;

    if (!cursor) break;
  }

  return follows;
}

// The viewer's own likes, read from their PDS: subject (diary) URI -> like record URIs.
// Constellation indexes likes asynchronously (seconds to hours behind), so it can't tell
// whether the viewer has liked an entry right after they did. The PDS is always current.
type ViewerLikes = Map<string, string[]>;

// One read shared by every card on a page; kept fresh by likeEntry/unlikeEntry.
const VIEWER_LIKES_TTL_MS = 30_000;
let viewerLikesCache: { did: string; at: number; promise: Promise<ViewerLikes> } | null = null;

export function clearViewerLikesCache() {
  viewerLikesCache = null;
}

async function fetchViewerLikes(did: string): Promise<ViewerLikes> {
  const agent = getAgent();
  const likes: ViewerLikes = new Map();
  for (const collection of LIKE_COLLECTIONS) {
    let cursor: string | undefined;
    do {
      const { data } = await agent.api.com.atproto.repo.listRecords({
        repo: did,
        collection,
        limit: 100,
        cursor,
      });
      for (const record of data.records) {
        const subject = (record.value as any)?.subject?.uri;
        if (!subject) continue;
        likes.set(subject, [...(likes.get(subject) ?? []), record.uri]);
      }
      cursor = data.cursor;
    } while (cursor);
  }
  return likes;
}

export function getViewerLikes(did: string, { fresh = false } = {}): Promise<ViewerLikes> {
  const cached = viewerLikesCache;
  if (!fresh && cached && cached.did === did && Date.now() - cached.at < VIEWER_LIKES_TTL_MS) {
    return cached.promise;
  }
  const promise = fetchViewerLikes(did);
  viewerLikesCache = { did, at: Date.now(), promise };
  // Don't keep a failed read around; the next caller retries.
  promise.catch(() => {
    if (viewerLikesCache?.promise === promise) viewerLikesCache = null;
  });
  return promise;
}

function setCachedViewerLikes(did: string, likes: ViewerLikes) {
  viewerLikesCache = { did, at: Date.now(), promise: Promise.resolve(likes) };
}

// Like an entry once: an existing like on the viewer's PDS is reused instead of adding a duplicate.
export async function likeEntry(uri: string, cid: string): Promise<{ uri: string }> {
  const agent = getAgent();
  const sessionDid = get(session).did;
  if (!sessionDid) throw new Error("Not authenticated");

  const likes = await getViewerLikes(sessionDid, { fresh: true });
  const existing = likes.get(uri);
  if (existing?.length) return { uri: existing[0] };

  const record: TriLinesLike = {
    subject: { uri, cid },
    createdAt: new Date().toISOString()
  };

  const { data } = await agent.api.com.atproto.repo.createRecord({
    repo: sessionDid,
    collection: IDS.TriLinesLike,
    record: record as any
  });
  likes.set(uri, [data.uri]);
  setCachedViewerLikes(sessionDid, likes);
  return data;
}

// Remove every like the viewer has on an entry (both collections), which also cleans up duplicates.
export async function unlikeEntry(subjectUri: string) {
  const agent = getAgent();
  const sessionDid = get(session).did;
  if (!sessionDid) throw new Error("Not authenticated");

  const likes = await getViewerLikes(sessionDid, { fresh: true });
  const likeUris = likes.get(subjectUri) ?? [];
  try {
    for (const likeUri of likeUris) {
      const [repo, collection, rkey] = likeUri.replace('at://', '').split('/');
      if (!repo || !collection || !rkey) throw new Error("Invalid URI");
      await agent.api.com.atproto.repo.deleteRecord({ repo, collection, rkey });
    }
  } catch (e) {
    // Some deletions may have gone through before the failure; re-read next time.
    clearViewerLikesCache();
    throw e;
  }
  likes.delete(subjectUri);
  setCachedViewerLikes(sessionDid, likes);
}

// Stars on an entry, from both the new and the legacy like collections.
export async function getEntryLikes(uri: string) {
  if (!uri) return [];
  const perCollection = await Promise.all(
    LIKE_COLLECTIONS.map((collection) => getEntryLikesIn(uri, collection))
  );
  return perCollection.flat();
}

async function getEntryLikesIn(uri: string, collection: string) {
  // links?target={uri}&collection={collection}&path={path}
  const endpoint = 'https://constellation.microcosm.blue/links';
  const links: any[] = [];
  let cursor: string | undefined;
  do {
    const url = new URL(endpoint);
    url.searchParams.set('target', uri);
    url.searchParams.set('collection', collection);
    url.searchParams.set('path', '.subject.uri');
    url.searchParams.set('limit', '100');
    if (cursor) url.searchParams.set('cursor', cursor);

    const res = await fetch(url.toString());
    if (!res.ok) {
      console.warn("Constellation fetch failed", res.status);
      break;
    }
    const data = await res.json();
    // Constellation /links endpoint typically returns an array of links.
    // Newer XRPC endpoints might return { links: [...] } or { linking_records: [...] }.
    // We handle both for robustness.
    if (Array.isArray(data)) return [...links, ...data].map((link) => ({ collection, ...link }));
    links.push(...(data.linking_records || (data as any).links || []));
    cursor = data.cursor || undefined;
  } while (cursor);
  return links.map((link) => ({ collection, ...link }));
}

// Author DID of a Constellation link, which may be nested under `value`
function linkAuthorDid(l: any): string | undefined {
  return l.author || l.did || l.value?.author || l.value?.did;
}

export function getBlobUrl(did: string, blob: BlobRef, type: 'fullsize' | 'thumbnail' = 'fullsize'): string {
  return `https://cdn.bsky.app/img/feed_${type}/plain/${did}/${blob.ref.toString()}@jpeg`;
}

export async function deleteAllData(did: string) {
  const agent = getAgent();
  const collections = [...ENTRY_COLLECTIONS, ...LIKE_COLLECTIONS];

  for (const collection of collections) {
    let cursor: string | undefined;
    let records: { uri: string; rkey: string }[] = [];

    // 1. List all records
    do {
      const { data } = await agent.api.com.atproto.repo.listRecords({
        repo: did,
        collection: collection,
        limit: 100,
        cursor: cursor
      });
      records = [
        ...records,
        ...data.records.map(r => ({ uri: r.uri, rkey: r.uri.split('/').pop()! }))
      ];
      cursor = data.cursor;
    } while (cursor);

    // 2. Delete all records
    // Using limitConcurrency to handle deletions in parallel batches
    await limitConcurrency(records, 10, async (record) => {
      await agent.api.com.atproto.repo.deleteRecord({
        repo: did,
        collection: collection,
        rkey: record.rkey
      });
    });
  }
  clearViewerLikesCache();
}

// Collect every DID linking to `target` via Constellation (paginated, de-duplicated server side)
async function getLinkingDids(target: string, collection: string, path: string): Promise<string[]> {
  const endpoint = 'https://constellation.microcosm.blue/links/distinct-dids';
  const dids: string[] = [];
  let cursor: string | undefined;
  do {
    const url = new URL(endpoint);
    url.searchParams.set('target', target);
    url.searchParams.set('collection', collection);
    url.searchParams.set('path', path);
    url.searchParams.set('limit', '100');
    if (cursor) url.searchParams.set('cursor', cursor);

    const res = await fetch(url.toString());
    if (!res.ok) {
      console.warn("Constellation fetch failed", res.status);
      break;
    }
    const data = await res.json();
    dids.push(...(data.linking_dids || []));
    cursor = data.cursor || undefined;
  } while (cursor);
  return dids;
}

// Likes on the crossposted Bluesky post and reactions on the crossposted Nagi post
// Likes from the other apps, merged with TriLinesAt stars by the caller (one count per DID):
// - Bluesky likes on the crossposted post
// - Nagi reactions on the diary itself (com.suibari.trilinesat.diary is shown natively in Nagi)
// - Nagi reactions on the legacy crossposted Nagi post (blue.trilinesat.diary entries only)
export async function getSharedPostLikerDids(entry: TriLinesEntry): Promise<string[]> {
  const [bskyDids, nagiDids, legacyNagiDids] = await Promise.all([
    entry.sharedPost?.uri
      ? getLinkingDids(entry.sharedPost.uri, 'app.bsky.feed.like', '.subject.uri').catch(() => [])
      : [],
    collectionOf(entry.uri) === IDS.TriLinesEntry
      ? getLinkingDids(entry.uri, IDS.NagiReaction, '.subject.uri').catch(() => [])
      : [],
    entry.sharedNagiPost?.uri
      ? getLinkingDids(entry.sharedNagiPost.uri, IDS.NagiReaction, '.subject.uri').catch(() => [])
      : [],
  ]);
  return [...bskyDids, ...nagiDids, ...legacyNagiDids];
}

export async function getPostInteractionState(entry: TriLinesEntry, viewerDid?: string, skipAvatarFetch = false) {
  try {
    const [links, sharedLikerDids, viewerLikes] = await Promise.all([
      getEntryLikes(entry.uri),
      getSharedPostLikerDids(entry),
      // Without a PDS read (signed out, or it failed) fall back to what Constellation knows.
      viewerDid && viewerDid === get(session).did
        ? getViewerLikes(viewerDid).catch((e) => {
            console.warn("Failed to read own likes from PDS", e);
            return null;
          })
        : Promise.resolve(null),
    ]);
    let viewerLikeUri: string | undefined;
    let trilinesLikerDids = links.map(linkAuthorDid).filter(Boolean) as string[];

    if (viewerDid && viewerLikes) {
      // The PDS is authoritative for the viewer: Constellation may still miss a new like or
      // still list a deleted one, so the viewer's own links there are ignored.
      viewerLikeUri = viewerLikes.get(entry.uri)?.[0];
      trilinesLikerDids = trilinesLikerDids.filter((did) => did !== viewerDid);
      if (viewerLikeUri) trilinesLikerDids.push(viewerDid);
    } else if (viewerDid) {
      const myLike = links.find((l: any) => linkAuthorDid(l) === viewerDid);

      if (myLike) {
        if (myLike.uri) {
          viewerLikeUri = myLike.uri;
        } else {
          const did = myLike.author || myLike.did;
          const rkey = myLike.rkey;
          const collection = myLike.collection || IDS.TriLinesLike;
          if (did && rkey) {
            viewerLikeUri = `at://${did}/${collection}/${rkey}`;
          }
        }
      }
    }

    // Same DID liking on multiple services counts as one
    const likerDids = Array.from(new Set([...trilinesLikerDids, ...sharedLikerDids]));
    const likeCount = likerDids.length;
    const viewerSharedLike = !!viewerDid && sharedLikerDids.includes(viewerDid);
    let avatars: any[] = [];
    let candidateDids: string[] = [];

    // Get candidate DIDs (limit 5)
    candidateDids = likerDids.slice(0, 5);

    if (!skipAvatarFetch && candidateDids.length > 0) {
      try {
        const publicAgent = new Agent("https://public.api.bsky.app");
        const { data } = await publicAgent.app.bsky.actor.getProfiles({
          actors: candidateDids,
        });
        avatars = data.profiles;
      } catch {
        // ignore
      }
    }

    return {
      likeCount,
      viewerLike: viewerLikeUri,
      viewerSharedLike,
      likeAvatars: avatars,
      candidateDids // Used for batch fetching
    };

  } catch (e) {
    console.warn(`Failed to fetch interactions for ${entry.uri}`, e);
    return { likeCount: 0, viewerLike: undefined, viewerSharedLike: false, likeAvatars: [], candidateDids: [] };
  }
}
