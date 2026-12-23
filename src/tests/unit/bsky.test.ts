import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';

// モックの定義
const {
  mockListRecords,
  mockGetRecord,
  mockResolveHandle,
  mockGetProfiles,
  mockUploadBlob,
  mockCreateRecord,
  mockPutRecord,
  mockDeleteRecord,
  mockImageCompression
} = vi.hoisted(() => {
  return {
    mockDeleteRecord: vi.fn(),
    mockPutRecord: vi.fn(),
    mockListRecords: vi.fn(),
    mockGetRecord: vi.fn(),
    mockResolveHandle: vi.fn(),
    mockGetProfiles: vi.fn(),
    mockUploadBlob: vi.fn(),
    mockCreateRecord: vi.fn(),
    mockImageCompression: vi.fn()
  };
});

// browser-image-compression のモック
vi.mock('browser-image-compression', () => {
  return {
    default: mockImageCompression
  };
});

// @atproto/api のモック
vi.mock('@atproto/api', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...(actual as object),
    // コンストラクタとして動作するように function で定義
    Agent: vi.fn(function () {
      return {
        api: {
          com: {
            atproto: {
              repo: {
                listRecords: mockListRecords,
                getRecord: mockGetRecord,
                createRecord: mockCreateRecord,
              }
            }
          }
        },
        resolveHandle: mockResolveHandle,
        uploadBlob: mockUploadBlob,
        app: {
          bsky: {
            actor: {
              getProfiles: mockGetProfiles
            }
          }
        }
      };
    }),
  };
});

// svelte/store のモック
vi.mock('svelte/store', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...(actual as object),
    get: vi.fn((store) => {
      if (store && store._id === 't') {
        return (key: string) => {
          if (key === 'share.template') return 'Diary Entry:';
          return key;
        };
      }
      if (store && store._id === 'locale') {
        return 'en';
      }

      // Default to session behavior (or specific check for session)
      return {
        did: 'did:self',
        agent: {
          api: {
            com: {
              atproto: {
                repo: {
                  listRecords: mockListRecords,
                  getRecord: mockGetRecord,
                  createRecord: mockCreateRecord,
                  putRecord: mockPutRecord, // Needed for createDiary update
                  deleteRecord: mockDeleteRecord
                }
              }
            }
          },
          resolveHandle: mockResolveHandle,
          uploadBlob: mockUploadBlob,
          app: {
            bsky: {
              actor: {
                getProfiles: mockGetProfiles
              },
              graph: {
                getFollows: vi.fn().mockResolvedValue({ data: { follows: [] } })
              }
            }
          }
        }
      };
    })
  };
});

// $lib/auth/session のモック
vi.mock('$lib/auth/session', () => ({
  session: { _id: 'session' }
}));

// $lib/i18n のモック
vi.mock('$lib/i18n', () => ({
  t: { _id: 't' },
  locale: { _id: 'locale' }
}));

import { getEntries, getGlobalFeed, getAllEntriesForRanking, getPostInteractionState, getPds, uploadImage, createDiary, parseHubCursor, getEntryLikes, StaleDiaryEditError, updateDiaryLines, likeEntry, unlikeEntry, clearViewerLikesCache } from '$lib/bsky';

globalThis.fetch = vi.fn();

// createDiary の共有指定。Nagi へのクロスポストは廃止した（Nagi は日記レコードを直接表示する）。
const shareOpt = (bluesky: boolean): any => ({ bluesky });
const NEW_ENTRY = 'com.suibari.trilinesat.diary';
const LEGACY_ENTRY = 'blue.trilinesat.diary';

// Node には Image が無いので、読み込み完了を即座に通知するスタブを用意する
function stubImage(width: number, height: number) {
  vi.stubGlobal('Image', class {
    naturalWidth = width;
    naturalHeight = height;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(_: string) { this.onload?.(); }
  });
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
}

describe('bsky utils', () => {

  beforeEach(() => {
    vi.resetAllMocks();
    clearViewerLikesCache();
    mockImageCompression.mockImplementation(async (file) => file); // デフォルトではそのまま返す(圧縮なしシミュレーション)
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('getPds', () => {
    it('did:plcのPDSを解決できること', async () => {
      const mockDid = 'did:plc:123';
      const mockPds = 'https://pds.example.com';

      (globalThis.fetch as Mock).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          service: [{ type: 'AtprotoPersonalDataServer', serviceEndpoint: mockPds }]
        })
      });

      const result = await getPds(mockDid);
      expect(result).toBe(mockPds);
      expect(globalThis.fetch).toHaveBeenCalledWith(`https://plc.directory/${mockDid}`);
    });
  });

  describe('getEntries', () => {
    it('ページネーションを処理して全レコードを取得できること', async () => {
      mockListRecords.mockImplementation(async ({ collection, cursor }: any) => {
        if (collection === NEW_ENTRY)
          return cursor
            ? { data: { cursor: undefined, records: [{ uri: 'uri2', cid: 'cid2', value: { text: 'entry2', createdAt: '2026-11-02T00:00:00Z' } }] } }
            : { data: { cursor: 'cursor-1', records: [{ uri: 'uri1', cid: 'cid1', value: { text: 'entry1', createdAt: '2026-11-03T00:00:00Z' } }] } };
        return { data: { cursor: undefined, records: [] } };
      });

      const entries = await getEntries('did:self');

      // 新NSIDを2ページ、旧NSIDを1ページ読む
      expect(mockListRecords).toHaveBeenCalledTimes(3);
      expect(entries).toHaveLength(2);
    });

    it('新旧両方のNSIDの日記を作成日時の新しい順にまとめること', async () => {
      mockListRecords.mockImplementation(async ({ collection }: any) => ({
        data: {
          records: collection === NEW_ENTRY
            ? [{ uri: `at://did:self/${NEW_ENTRY}/n1`, cid: 'c', value: { createdAt: '2026-11-03T00:00:00Z' } }]
            : [
                { uri: `at://did:self/${LEGACY_ENTRY}/o1`, cid: 'c', value: { createdAt: '2026-11-04T00:00:00Z' } },
                { uri: `at://did:self/${LEGACY_ENTRY}/o2`, cid: 'c', value: { createdAt: '2026-10-01T00:00:00Z' } },
              ],
        },
      }));

      const entries = await getEntries('did:self');
      expect(entries.map((e: any) => e.uri.split('/').pop())).toEqual(['o1', 'n1', 'o2']);
    });
  });

  describe('getGlobalFeed', () => {
    it('Constellationからフィードを取得し、レコードを解決できること', async () => {
      (globalThis.fetch as Mock).mockImplementation(async (url: string) => {
        if (url.includes('constellation') && url.includes(encodeURIComponent(NEW_ENTRY))) {
          return { ok: true, json: async () => [] };
        }
        if (url.includes('constellation')) {
          return {
            ok: true,
            json: async () => ([
              {
                did: 'did:plc:author1',
                rkey: 'rkey1',
                value: { text: 'Available in Constellation' },
                createdAt: '2024-01-01T10:00:00Z'
              },
              {
                did: 'did:plc:author2',
                rkey: 'rkey2',
                createdAt: '2024-01-01T09:00:00Z'
              }
            ])
          };
        } else if (url.includes('plc.directory')) {
          return {
            ok: true,
            json: async () => ({
              service: [{ type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.author2.com' }]
            })
          };
        }
        return { ok: false, statusText: 'Not Found' };
      });

      mockGetRecord.mockResolvedValue({
        data: {
          uri: 'at://did:plc:author2/col/rkey2',
          cid: 'cid2',
          value: { text: 'Fetched from PDS', createdAt: '2024-01-01T09:00:00Z' }
        }
      });

      const { posts } = await getGlobalFeed();

      expect(posts).toHaveLength(2);
      expect(posts[0].text).toBe('Available in Constellation');
      expect(posts[1].text).toBe('Fetched from PDS');
      // 旧NSIDのリンクは旧NSIDで PDS から引く
      expect(mockGetRecord).toHaveBeenCalledWith(expect.objectContaining({ collection: LEGACY_ENTRY }));
    });

    it('新旧のコレクションを別々に引き、カーソルをまとめて返すこと', async () => {
      const requested: string[] = [];
      (globalThis.fetch as Mock).mockImplementation(async (url: string) => {
        const parsed = new URL(url);
        requested.push(`${parsed.searchParams.get('collection')}:${parsed.searchParams.get('cursor') ?? ''}`);
        const collection = parsed.searchParams.get('collection');
        return {
          ok: true,
          json: async () => ({
            cursor: collection === NEW_ENTRY ? 'n-next' : undefined,
            linking_records: [],
          }),
        };
      });

      const first = await getGlobalFeed();
      expect(requested.sort()).toEqual([`${LEGACY_ENTRY}:`, `${NEW_ENTRY}:`]);
      expect(parseHubCursor(first.cursor)).toEqual({ [NEW_ENTRY]: 'n-next', [LEGACY_ENTRY]: null });

      requested.length = 0;
      const second = await getGlobalFeed(first.cursor);
      // 終わった旧NSIDはもう引かない
      expect(requested).toEqual([`${NEW_ENTRY}:n-next`]);
      expect(second.cursor).toBe(JSON.stringify({ [NEW_ENTRY]: 'n-next', [LEGACY_ENTRY]: null }));
    });

    it('移行前の素のカーソルは旧NSIDの続きとして扱うこと', () => {
      expect(parseHubCursor('old-cursor')).toEqual({ [NEW_ENTRY]: null, [LEGACY_ENTRY]: 'old-cursor' });
      expect(parseHubCursor(undefined)).toBeUndefined();
    });
  });

  describe('getAllEntriesForRanking', () => {
    it('ページネーションを行い、すべてのリンクを取得できること', async () => {
      let callCount = 0;
      (globalThis.fetch as Mock).mockImplementation(async (url: string) => {
        if (url.includes('constellation') && url.includes(encodeURIComponent(NEW_ENTRY))) {
          return { ok: true, json: async () => ({ cursor: undefined, links: [{ did: 'did:3', rkey: 'rkey3' }] }) };
        }
        if (url.includes('constellation')) {
          callCount++;
          if (callCount === 1) {
            return {
              ok: true,
              json: async () => ({
                cursor: 'next-page',
                links: [{ did: 'did:1', rkey: 'rkey1' }]
              })
            };
          } else {
            return {
              ok: true,
              json: async () => ({
                cursor: undefined,
                links: [{ did: 'did:2', rkey: 'rkey2' }]
              })
            };
          }
        }
        return { ok: false };
      });

      const entries = await getAllEntriesForRanking();

      expect(entries).toHaveLength(3);
      expect(entries.map((e) => e.authorDid).sort()).toEqual(['did:1', 'did:2', 'did:3']);
      // リンクのコレクションから URI を組み立てる
      expect(entries.find((e) => e.authorDid === 'did:3')?.uri).toBe(`at://did:3/${NEW_ENTRY}/rkey3`);
      expect(entries.find((e) => e.authorDid === 'did:1')?.uri).toBe(`at://did:1/${LEGACY_ENTRY}/rkey1`);
    });
  });

  describe('getPostInteractionState', () => {
    // 自分の like は PDS から読む。既定では自分の like は無い。
    beforeEach(() => {
      mockListRecords.mockResolvedValue({ data: { records: [] } });
    });

    // 実物の Constellation /links と同じ形（linking_records）で返す
    const linksResponse = (records: { did: string; collection: string; rkey: string }[]) => ({
      ok: true,
      json: async () => ({ total: records.length, linking_records: records, cursor: null }),
    });

    it('いいね数と自分のいいね状態を取得できること', async () => {
      const entryUri = 'at://did:author/com.suibari.trilinesat.diary/rkey';
      const viewerDid = 'did:self';
      const myLike = 'at://did:self/com.suibari.trilinesat.like/1';

      (globalThis.fetch as Mock).mockImplementation(async (url: string) => {
        const collection = new URL(url).searchParams.get('collection')!;
        if (collection !== 'com.suibari.trilinesat.like') return linksResponse([]);
        return linksResponse([
          { did: 'did:other', collection, rkey: 'o1' },
          { did: 'did:self', collection, rkey: '1' },
        ]);
      });
      mockListRecords.mockImplementation(async ({ collection }: any) => ({
        data: {
          records: collection === 'com.suibari.trilinesat.like'
            ? [{ uri: myLike, cid: 'c', value: { subject: { uri: entryUri, cid: 'x' } } }]
            : [],
        },
      }));

      mockGetProfiles.mockResolvedValueOnce({
        data: {
          profiles: [
            { did: 'did:other', avatar: 'http://img/other.jpg' },
            { did: 'did:self', avatar: 'http://img/self.jpg' }
          ]
        }
      });

      const result = await getPostInteractionState({ uri: entryUri } as any, viewerDid);

      expect(result.likeCount).toBe(2);
      expect(result.viewerLike).toBe(myLike);
    });

    it('PDSから自分のlikeを読めない場合はConstellationの結果で判定すること', async () => {
      const entryUri = 'at://did:author/com.suibari.trilinesat.diary/rkey';
      (globalThis.fetch as Mock).mockImplementation(async (url: string) => {
        const collection = new URL(url).searchParams.get('collection')!;
        if (collection !== 'com.suibari.trilinesat.like') return linksResponse([]);
        return linksResponse([{ did: 'did:self', collection, rkey: 'l1' }]);
      });
      mockListRecords.mockRejectedValue(new Error('PDS down'));

      const result = await getPostInteractionState({ uri: entryUri } as any, 'did:self', true);

      expect(result.likeCount).toBe(1);
      expect(result.viewerLike).toBe('at://did:self/com.suibari.trilinesat.like/l1');
    });

    it('Bsky/Nagiの共有投稿へのいいねを合算し、同じDIDは1つとして数えること', async () => {
      const entry = {
        uri: 'at://did:author/blue.trilinesat.diary/rkey',
        sharedPost: { uri: 'at://did:author/app.bsky.feed.post/bsky', cid: 'c1' },
        sharedNagiPost: { uri: 'at://did:author/com.suibari.nagi.post/nagi', cid: 'c2' },
      };

      (globalThis.fetch as Mock).mockImplementation(async (url: string) => {
        const u = new URL(url);
        const collection = u.searchParams.get('collection');
        if (collection === 'blue.trilinesat.like') {
          return { ok: true, json: async () => ({ linking_records: [{ did: 'did:a', collection, rkey: 'l1' }] }) };
        }
        if (collection === 'app.bsky.feed.like') {
          return { ok: true, json: async () => ({ linking_dids: ['did:a', 'did:b', 'did:self'], cursor: null }) };
        }
        if (collection === 'com.suibari.nagi.reaction') {
          return { ok: true, json: async () => ({ linking_dids: ['did:b', 'did:c'], cursor: null }) };
        }
        return { ok: false, json: async () => ({}) };
      });

      const result = await getPostInteractionState(entry as any, 'did:self', true);

      expect(result.likeCount).toBe(4); // did:a, did:b, did:self, did:c
      expect(result.viewerLike).toBeUndefined();
      expect(result.viewerSharedLike).toBe(true);
      expect(result.candidateDids).toEqual(['did:a', 'did:b', 'did:self', 'did:c']);
    });

    it('新NSIDの日記では、TriLinesAtのスター・Blueskyのいいね・日記へのNagiリアクションを1人1回で合算すること', async () => {
      const entry = {
        uri: 'at://did:author/com.suibari.trilinesat.diary/rkey',
        sharedPost: { uri: 'at://did:author/app.bsky.feed.post/bsky', cid: 'c1' },
      };
      const reactionTargets: string[] = [];

      (globalThis.fetch as Mock).mockImplementation(async (url: string) => {
        const u = new URL(url);
        const collection = u.searchParams.get('collection');
        if (collection === 'com.suibari.trilinesat.like') {
          return { ok: true, json: async () => ({ linking_records: [{ did: 'did:star', collection, rkey: 'l1' }] }) };
        }
        if (collection === 'app.bsky.feed.like') {
          return { ok: true, json: async () => ({ linking_dids: ['did:bsky', 'did:star'], cursor: null }) };
        }
        if (collection === 'com.suibari.nagi.reaction') {
          reactionTargets.push(u.searchParams.get('target')!);
          return { ok: true, json: async () => ({ linking_dids: ['did:nagi', 'did:self'], cursor: null }) };
        }
        return { ok: true, json: async () => ({ linking_records: [] }) };
      });

      const result = await getPostInteractionState(entry as any, 'did:self', true);

      // 日記そのものを指す Nagi リアクションを数える（Nagi へのクロスポストは無い）。
      expect(reactionTargets).toEqual([entry.uri]);
      expect(result.likeCount).toBe(4); // did:star, did:bsky, did:nagi, did:self
      expect(result.viewerLike).toBeUndefined();
      expect(result.viewerSharedLike).toBe(true);
    });

    it('旧NSIDの日記では、日記URIへのNagiリアクションは引かないこと', async () => {
      const entry = { uri: 'at://did:author/blue.trilinesat.diary/rkey' };
      const reactionTargets: string[] = [];

      (globalThis.fetch as Mock).mockImplementation(async (url: string) => {
        const u = new URL(url);
        if (u.searchParams.get('collection') === 'com.suibari.nagi.reaction')
          reactionTargets.push(u.searchParams.get('target')!);
        return { ok: true, json: async () => ({ linking_records: [], linking_dids: [] }) };
      });

      await getPostInteractionState(entry as any, undefined, true);
      expect(reactionTargets).toEqual([]);
    });

    it('共有投稿へのいいね取得をページングして全件集めること', async () => {
      const entry = {
        uri: 'at://did:author/blue.trilinesat.diary/rkey',
        sharedPost: { uri: 'at://did:author/app.bsky.feed.post/bsky', cid: 'c1' },
      };

      (globalThis.fetch as Mock).mockImplementation(async (url: string) => {
        const u = new URL(url);
        if (u.searchParams.get('collection') !== 'app.bsky.feed.like') {
          return { ok: true, json: async () => ({ linking_records: [] }) };
        }
        return u.searchParams.get('cursor')
          ? { ok: true, json: async () => ({ linking_dids: ['did:y'], cursor: null }) }
          : { ok: true, json: async () => ({ linking_dids: ['did:x'], cursor: 'next' }) };
      });

      const result = await getPostInteractionState(entry as any, undefined, true);

      expect(result.likeCount).toBe(2);
    });

    it('TriLinesのいいね取得をページングし、value配下のDIDも数えること', async () => {
      const entry = { uri: 'at://did:author/blue.trilinesat.diary/rkey' };
      mockListRecords.mockImplementation(async ({ collection }: any) => ({
        data: {
          records: collection === 'blue.trilinesat.like'
            ? [{ uri: 'at://did:self/blue.trilinesat.like/l2', cid: 'c', value: { subject: { uri: entry.uri, cid: 'x' } } }]
            : [],
        },
      }));

      (globalThis.fetch as Mock).mockImplementation(async (url: string) => {
        const u = new URL(url);
        return u.searchParams.get('cursor')
          ? { ok: true, json: async () => ({ linking_records: [{ did: 'did:self', collection: 'blue.trilinesat.like', rkey: 'l2' }], cursor: null }) }
          : { ok: true, json: async () => ({ linking_records: [{ value: { did: 'did:nested' } }], cursor: 'next' }) };
      });

      const result = await getPostInteractionState(entry as any, 'did:self', true);

      expect(result.likeCount).toBe(2);
      expect(result.candidateDids).toEqual(['did:nested', 'did:self']);
      expect(result.viewerLike).toBe('at://did:self/blue.trilinesat.like/l2');
    });
  });

  describe('uploadImage', () => {
    it('1MB以下の画像はそのままアップロードされること', async () => {
      const smallBlob = new Blob(['a'.repeat(500)], { type: 'image/png' });
      mockUploadBlob.mockResolvedValue({ data: { blob: 'uploaded-blob' } });

      await uploadImage(smallBlob);

      expect(mockUploadBlob).toHaveBeenCalledWith(smallBlob, expect.anything());
      expect(mockImageCompression).not.toHaveBeenCalled();
    });

    it('1MB近い画像(950KB超)は圧縮されてアップロードされること', async () => {
      // 950KB + 1byte
      const largeBlob = new Blob(['a'.repeat(950001)], { type: 'image/png' });
      const compressedBlob = new Blob(['compressed'], { type: 'image/png' });

      mockImageCompression.mockResolvedValue(compressedBlob);
      mockUploadBlob.mockResolvedValue({ data: { blob: 'uploaded-blob' } });

      await uploadImage(largeBlob);

      expect(mockImageCompression).toHaveBeenCalled();
      expect(mockUploadBlob).toHaveBeenCalledWith(compressedBlob, expect.anything());
    });
  });

  describe('createDiary', () => {
    it('Blueskyに共有する場合、リンクファセット付きで投稿されること', async () => {
      mockCreateRecord.mockResolvedValue({
        data: { uri: 'at://did:self/app.bsky.feed.post/rkey123', cid: 'cid' }
      });
      mockUploadBlob.mockResolvedValue({ data: { blob: 'blob' } });

      const lines = [{ text: 'Diary entry' }];
      await createDiary(lines, shareOpt(true));

      // Verify the post creation call (second call)
      // First call is creating the TriLinesEntry, second is sharing to Bluesky
      expect(mockCreateRecord).toHaveBeenCalledTimes(2);

      const postCall = mockCreateRecord.mock.calls[1][0];
      expect(postCall.collection).toBe('app.bsky.feed.post');

      const record = postCall.record;
      // text should contain the link label
      expect(record.text).toContain('📓TriLinesAtで見る');
      // text should NOT contain the raw URL
      expect(record.text).not.toContain('https://trilinesat.suibari.com/entry/did:self/');

      // Check facets
      expect(record.facets).toBeDefined();
      const linkFacet = record.facets.find((f: any) =>
        f.features[0].$type === 'app.bsky.richtext.facet#link'
      );
      expect(linkFacet).toBeDefined();
      expect(linkFacet.features[0].uri).toMatch(/https:\/\/trilinesat\.suibari\.com\/entry\/did:self\/.*/);

      // Verify text slice matches the link label
      const encoder = new TextEncoder();
      const textBuffer = encoder.encode(record.text);
      const linkText = new TextDecoder().decode(
        textBuffer.slice(linkFacet.index.byteStart, linkFacet.index.byteEnd)
      );
      expect(linkText).toBe('📓TriLinesAtで見る');
    });

    it('共有なしの場合、日記レコードのみ作成されること', async () => {
      mockCreateRecord.mockResolvedValue({
        data: { uri: `at://did:self/${NEW_ENTRY}/rkey123`, cid: 'cid' }
      });

      const result = await createDiary([{ text: 'Diary entry' }], { bluesky: false });

      expect(mockCreateRecord).toHaveBeenCalledTimes(1);
      expect(mockPutRecord).not.toHaveBeenCalled();
      expect(result.shareErrors).toEqual([]);
    });

    it('Nagiへのクロスポストは作らないこと（Nagiは日記レコードを直接表示する）', async () => {
      mockCreateRecord.mockImplementation(async ({ collection }: any) => ({
        data: { uri: `at://did:self/${collection}/rkey123`, cid: 'cid' }
      }));

      await createDiary([{ text: 'Diary entry' }], { bluesky: true, nagi: true } as any);

      const collections = mockCreateRecord.mock.calls.map(([args]: any) => args.collection);
      expect(collections).toEqual([NEW_ENTRY, 'app.bsky.feed.post']);
    });

    it('日記にshareToNagiの印を付けないこと（Nagiへの公開はNagiからだけ行う）', async () => {
      mockCreateRecord.mockImplementation(async ({ collection }: any) => ({
        data: { uri: `at://did:self/${collection}/rkey123`, cid: 'cid' }
      }));

      await createDiary([{ text: 'Diary entry' }], { bluesky: false });
      expect(mockCreateRecord.mock.calls[0][0].record).not.toHaveProperty('shareToNagi');

      // 古い呼び出し方で nagi を渡されても印は付けない。
      mockCreateRecord.mockClear();
      await createDiary([{ text: 'Diary entry' }], { bluesky: true, nagi: true } as any);
      expect(mockCreateRecord.mock.calls[0][0].record).not.toHaveProperty('shareToNagi');
      const putRecord = mockPutRecord.mock.calls.at(-1)?.[0]?.record;
      if (putRecord) expect(putRecord).not.toHaveProperty('shareToNagi');
    });

    it('日記への投稿参照の保存に失敗した場合、linkErrorが返ること', async () => {
      mockCreateRecord.mockImplementation(async ({ collection }: any) => ({
        data: { uri: `at://did:self/${collection}/rkey123`, cid: 'cid' }
      }));
      mockPutRecord.mockRejectedValueOnce(new Error('InvalidSwap'));

      const result = await createDiary([{ text: 'Diary entry' }], { bluesky: true });

      expect(mockPutRecord).toHaveBeenCalledTimes(1);
      expect(result.shareErrors).toEqual([]);
      expect(result.linkError).toBe(true);
    });
  });

  // 送信内容を固定する特性テスト。com.suibari.trilinesat.diary への移行で、日記レコードは
  // $type と langs を持ち、authorDid と空の image / sharedPost を書かなくなった。Bluesky 投稿は変更前と同じ。
  describe('互換性: createDiary の Bluesky 共有', () => {
    const NOW = '2025-01-02T03:04:05.000Z';
    const ENTRY_URI = `at://did:self/${NEW_ENTRY}/rkey123`;
    const HUB = 'at://did:plc:uixgxpiqf4i63p6rgpu7ytmx/app.bsky.actor.profile/self';
    const lines = [{ text: 'A' }, { text: 'B' }, { text: 'C' }];

    beforeEach(() => {
      vi.setSystemTime(new Date(NOW));
      mockCreateRecord.mockImplementation(async ({ collection }: any) => (
        collection === NEW_ENTRY
          ? { data: { uri: ENTRY_URI, cid: 'entry-cid' } }
          : { data: { uri: `at://did:self/${collection}/post1`, cid: 'post-cid' } }
      ));
      mockUploadBlob.mockResolvedValue({ data: { blob: 'blob-ref' } });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('共有なしでは日記レコードだけを変更前と同じ内容で作成すること', async () => {
      await createDiary(lines, shareOpt(false));

      expect(mockCreateRecord).toHaveBeenCalledTimes(1);
      expect(mockCreateRecord.mock.calls[0][0]).toEqual({
        repo: 'did:self',
        collection: NEW_ENTRY,
        record: {
          $type: NEW_ENTRY,
          lines: [{ text: 'A' }, { text: 'B' }, { text: 'C' }],
          langs: ['en'],
          createdAt: NOW,
          hubRef: HUB,
        },
      });
      expect(mockPutRecord).not.toHaveBeenCalled();
    });

    it('Bluesky投稿・日記更新の引数が変更前と完全に一致すること', async () => {
      stubImage(800, 600);
      const image = new Blob(['x'], { type: 'image/png' });

      await createDiary([{ text: 'A', image }, { text: 'B' }, { text: 'C' }], shareOpt(true));

      expect(mockCreateRecord).toHaveBeenCalledTimes(2);

      // 1. 日記レコード
      const entryRecord = {
        $type: NEW_ENTRY,
        lines: [{ text: 'A', image: 'blob-ref' }, { text: 'B' }, { text: 'C' }],
        langs: ['en'],
        createdAt: NOW,
        hubRef: HUB,
      };
      expect(mockCreateRecord.mock.calls[0][0]).toEqual({
        repo: 'did:self',
        collection: NEW_ENTRY,
        record: entryRecord,
      });

      // 2. Bluesky 投稿
      const part1 = 'Diary Entry:\n\nA\nB\nC\n\n';
      const label = '📓TriLinesAtで見る';
      const part2 = `${part1}${label}\n\n`;
      const text = `${part2}#TriLinesAt`;
      const bytes = (str: string) => new TextEncoder().encode(str).byteLength;

      const postArgs = mockCreateRecord.mock.calls[1][0];
      expect(Object.keys(postArgs).sort()).toEqual(['collection', 'record', 'repo']);
      expect(postArgs).toEqual({
        repo: 'did:self',
        collection: 'app.bsky.feed.post',
        record: {
          $type: 'app.bsky.feed.post',
          text,
          facets: [
            {
              index: { byteStart: bytes(part2), byteEnd: bytes(text) },
              features: [{ $type: 'app.bsky.richtext.facet#tag', tag: 'TriLinesAt' }],
            },
            {
              index: { byteStart: bytes(part1), byteEnd: bytes(part1 + label) },
              features: [{
                $type: 'app.bsky.richtext.facet#link',
                uri: 'https://trilinesat.suibari.com/entry/did:self/rkey123',
              }],
            },
          ],
          createdAt: NOW,
          langs: ['en'],
          embed: {
            $type: 'app.bsky.embed.images',
            images: [{ image: 'blob-ref', alt: 'A', aspectRatio: { width: 800, height: 600 } }],
          },
        },
      });

      // 3. 日記レコードへの sharedPost 書き戻し
      expect(mockPutRecord).toHaveBeenCalledTimes(1);
      expect(mockPutRecord.mock.calls[0][0]).toEqual({
        repo: 'did:self',
        collection: NEW_ENTRY,
        rkey: 'rkey123',
        record: { ...entryRecord, sharedPost: { uri: 'at://did:self/app.bsky.feed.post/post1', cid: 'post-cid' } },
        swapRecord: 'entry-cid',
      });
    });

    it('画像に alt があれば日記と Bluesky 投稿の両方に使うこと', async () => {
      stubImage(800, 600);
      const image = new Blob(['x'], { type: 'image/png' });

      await createDiary([{ text: 'A', image, alt: ' 猫の写真 ' }, { text: 'B' }, { text: 'C' }], shareOpt(true));

      expect(mockCreateRecord.mock.calls[0][0].record.lines[0]).toEqual({ text: 'A', image: 'blob-ref', alt: '猫の写真' });
      expect(mockCreateRecord.mock.calls[1][0].record.embed.images[0].alt).toBe('猫の写真');
    });

    it('画像なしならembedを付けず、長い本文は200文字で要約すること', async () => {
      const long = 'x'.repeat(50);
      await createDiary([{ text: long }, { text: long }, { text: long }, { text: long }, { text: long }], shareOpt(true));

      const record = mockCreateRecord.mock.calls[1][0].record;
      expect(record.embed).toBeUndefined();
      const summary = Array(5).fill(long).join('\n').substring(0, 200) + '...';
      expect(record.text).toBe(`Diary Entry:\n\n${summary}\n\n📓TriLinesAtで見る\n\n#TriLinesAt`);
    });

    it('Bluesky投稿に失敗しても例外を投げず、日記の更新もしないこと', async () => {
      mockCreateRecord.mockImplementation(async ({ collection }: any) => {
        if (collection === 'app.bsky.feed.post') throw new Error('boom');
        return { data: { uri: ENTRY_URI, cid: 'entry-cid' } };
      });

      await expect(createDiary(lines, shareOpt(true))).resolves.toBeDefined();
      expect(mockPutRecord).not.toHaveBeenCalled();
    });
  });

  describe('getEntryLikes', () => {
    it('新旧両方のスターを集め、それぞれのコレクションを付けること', async () => {
      (globalThis.fetch as Mock).mockImplementation(async (url: string) => {
        const collection = new URL(url).searchParams.get('collection');
        return {
          ok: true,
          json: async () => ({ linking_records: [{ did: collection === 'blue.trilinesat.like' ? 'did:old' : 'did:new', rkey: 'l' }] }),
        };
      });

      const links = await getEntryLikes('at://did:a/com.suibari.trilinesat.diary/r');
      expect(links).toEqual(
        expect.arrayContaining([
          { collection: 'com.suibari.trilinesat.like', did: 'did:new', rkey: 'l' },
          { collection: 'blue.trilinesat.like', did: 'did:old', rkey: 'l' },
        ]),
      );
    });
  });

  describe('updateDiaryLines', () => {
    it('編集してもNagiへの公開の印（shareToNagi）など既存の項目を残すこと', async () => {
      const uri = `at://did:self/${NEW_ENTRY}/r1`;
      mockGetRecord.mockResolvedValueOnce({
        data: {
          uri,
          cid: 'cid-before',
          value: {
            $type: NEW_ENTRY,
            lines: [{ text: 'a' }, { text: 'b' }, { text: 'c' }],
            createdAt: '2026-11-30T00:00:00.000Z',
            hubRef: 'at://hub',
            shareToNagi: true,
            replyGate: 'bot',
          },
        },
      });
      mockPutRecord.mockResolvedValueOnce({ data: { uri, cid: 'cid-after' } });

      await updateDiaryLines(uri, 'cid-before', ['A', 'B', 'C']);

      const args = mockPutRecord.mock.calls.at(-1)?.[0];
      expect(args.swapRecord).toBe('cid-before');
      expect(args.record).toMatchObject({
        shareToNagi: true,
        replyGate: 'bot',
        hubRef: 'at://hub',
        lines: [{ text: 'A' }, { text: 'B' }, { text: 'C' }],
      });
    });

    it.each([NEW_ENTRY, LEGACY_ENTRY])('公開の印がない日記 %s を編集しても印を付けない', async (collection) => {
      const uri = `at://did:self/${collection}/r1`;
      mockGetRecord.mockResolvedValueOnce({
        data: { uri, cid: 'cid-before', value: { $type: collection, lines: [{ text: 'a' }] } },
      });
      mockPutRecord.mockResolvedValueOnce({ data: { uri, cid: 'cid-after' } });

      await updateDiaryLines(uri, 'cid-before', ['A']);

      const args = mockPutRecord.mock.calls[0][0];
      expect(args.collection).toBe(collection);
      expect(args.swapRecord).toBe('cid-before');
      expect(args.record).not.toHaveProperty('shareToNagi');
    });

    it('表示後に公開状態が変わった日記は書き換えない', async () => {
      const uri = `at://did:self/${NEW_ENTRY}/r1`;
      mockGetRecord.mockResolvedValueOnce({
        data: {
          uri,
          cid: 'cid-now-shared',
          value: { $type: NEW_ENTRY, lines: [{ text: 'a' }], shareToNagi: true },
        },
      });

      await expect(updateDiaryLines(uri, 'cid-when-opened', ['A'])).rejects.toBeInstanceOf(StaleDiaryEditError);
      expect(mockPutRecord).not.toHaveBeenCalled();
    });
  });

  describe('getEntries の authorDid', () => {
    it('レコード本体のauthorDidではなくリポジトリのDIDを採用すること', async () => {
      mockListRecords.mockImplementation(async ({ collection }: any) => ({
        data: {
          records: collection === LEGACY_ENTRY
            ? [{ uri: `at://did:self/${LEGACY_ENTRY}/r1`, cid: 'c1', value: { authorDid: 'did:plc:someone-else' } }]
            : [],
        },
      }));

      const entries = await getEntries('did:self');
      expect(entries[0].authorDid).toBe('did:self');
    });
  });

  // issue #37: ♡を押してアプリに戻ると消えている。
  // 書き込みは本人の PDS に即時に入るが、Constellation は非同期に（数秒〜数時間遅れて）反映する。
  // そのため偽物の Constellation は flush() するまで新しいレコードを返さず、削除も反映しない。
  describe('like の往復（PDS と Constellation の反映遅れ）', () => {
    const SELF = 'did:self';
    const NEW_LIKE = 'com.suibari.trilinesat.like';
    const LEGACY_LIKE = 'blue.trilinesat.like';
    const ENTRY = `at://did:author/${NEW_ENTRY}/e1`;
    const OTHER_ENTRY = `at://did:author/${NEW_ENTRY}/e2`;

    type Rec = { uri: string; cid: string; value: any };

    // 実際に保存・削除する PDS の偽物。1ページ2件に絞ってページングも通す。
    function createFakePds() {
      const repos = new Map<string, Rec[]>(); // `${did}/${collection}` -> records
      let seq = 0;
      const key = (repo: string, collection: string) => `${repo}/${collection}`;
      const listOf = (repo: string, collection: string) => repos.get(key(repo, collection)) ?? [];
      const put = (repo: string, collection: string, value: any): Rec => {
        const rkey = `r${++seq}`;
        const rec = { uri: `at://${repo}/${collection}/${rkey}`, cid: `cid${seq}`, value };
        repos.set(key(repo, collection), [...listOf(repo, collection), rec]);
        return rec;
      };
      return {
        put,
        records: listOf,
        all: () =>
          [...repos.entries()].flatMap(([k, recs]) => {
            const [repo, ...rest] = k.split('/');
            return recs.map((r) => ({ repo, collection: rest.join('/'), rkey: r.uri.split('/').pop()!, value: r.value }));
          }),
        createRecord: async ({ repo, collection, record }: any) => {
          const rec = put(repo, collection, record);
          return { data: { uri: rec.uri, cid: rec.cid } };
        },
        deleteRecord: async ({ repo, collection, rkey }: any) => {
          repos.set(key(repo, collection), listOf(repo, collection).filter((r) => !r.uri.endsWith(`/${rkey}`)));
          return { data: {} };
        },
        listRecords: async ({ repo, collection, cursor }: any) => {
          const recs = listOf(repo, collection);
          const start = cursor ? Number(cursor) : 0;
          const next = start + 2 < recs.length ? String(start + 2) : undefined;
          return { data: { records: recs.slice(start, start + 2), cursor: next } };
        },
      };
    }

    let pds: ReturnType<typeof createFakePds>;
    // Constellation が把握しているレコード（flush 時点の PDS のスナップショット）
    let indexed: { repo: string; collection: string; rkey: string; value: any }[];
    const flush = () => { indexed = pds.all(); };

    beforeEach(() => {
      pds = createFakePds();
      mockCreateRecord.mockImplementation(pds.createRecord);
      mockDeleteRecord.mockImplementation(pds.deleteRecord);
      mockListRecords.mockImplementation(pds.listRecords);

      // 他人の like は反映済み
      pds.put('did:other', NEW_LIKE, { subject: { uri: ENTRY, cid: 'x' }, createdAt: '2026-12-01T00:00:00Z' });
      flush();

      // 実物の Constellation と同じ形で返す
      (globalThis.fetch as Mock).mockImplementation(async (url: string) => {
        const u = new URL(url);
        const target = u.searchParams.get('target');
        const collection = u.searchParams.get('collection');
        if (u.pathname === '/links/distinct-dids') {
          return { ok: true, json: async () => ({ total: 0, linking_dids: [], cursor: null }) };
        }
        const linking_records = indexed
          .filter((r) => r.collection === collection && r.value?.subject?.uri === target)
          .map((r) => ({ did: r.repo, collection: r.collection, rkey: r.rkey }));
        return { ok: true, json: async () => ({ total: linking_records.length, linking_records, cursor: null }) };
      });
    });

    const myLikes = (subject: string) =>
      [NEW_LIKE, LEGACY_LIKE].flatMap((c) => pds.records(SELF, c)).filter((r) => r.value.subject.uri === subject);

    it('シナリオ1: 押した直後、Constellationに反映される前に読み直しても♡が付いていて、件数に自分を含むこと', async () => {
      const { uri } = await likeEntry(ENTRY, 'cid-e1');

      clearViewerLikesCache(); // アプリを離れて戻った（モジュールの状態も消えた）想定
      const state = await getPostInteractionState({ uri: ENTRY } as any, SELF, true);

      expect(state.viewerLike).toBe(uri);
      expect(state.likeCount).toBe(2); // did:other + 自分
      expect(state.candidateDids).toEqual(['did:other', SELF]);
    });

    it('シナリオ1: Constellationに反映された後も自分を二重に数えないこと', async () => {
      const { uri } = await likeEntry(ENTRY, 'cid-e1');
      flush();

      clearViewerLikesCache();
      const state = await getPostInteractionState({ uri: ENTRY } as any, SELF, true);

      expect(state.viewerLike).toBe(uri);
      expect(state.likeCount).toBe(2);
    });

    it('シナリオ3: 戻ってきて2回押してもlikeは1件しか作られないこと', async () => {
      const first = await likeEntry(ENTRY, 'cid-e1');
      clearViewerLikesCache();
      const second = await likeEntry(ENTRY, 'cid-e1');

      expect(second.uri).toBe(first.uri);
      expect(myLikes(ENTRY)).toHaveLength(1);
      expect(mockCreateRecord).toHaveBeenCalledTimes(1);
    });

    it('シナリオ3: 外すと新旧コレクションの重複も含めて自分のlikeが全部消え、他の日記のlikeは残ること', async () => {
      // 既存の重複データ（新2件・旧1件）と、別の日記への like
      pds.put(SELF, NEW_LIKE, { subject: { uri: ENTRY, cid: 'x' } });
      pds.put(SELF, NEW_LIKE, { subject: { uri: ENTRY, cid: 'x' } });
      pds.put(SELF, LEGACY_LIKE, { subject: { uri: ENTRY, cid: 'x' } });
      const keep = pds.put(SELF, NEW_LIKE, { subject: { uri: OTHER_ENTRY, cid: 'y' } });
      flush();

      await unlikeEntry(ENTRY);

      expect(myLikes(ENTRY)).toHaveLength(0);
      expect(myLikes(OTHER_ENTRY).map((r) => r.uri)).toEqual([keep.uri]);
      expect(mockDeleteRecord).toHaveBeenCalledTimes(3);

      // Constellation にはまだ削除前の like が残っているが、自分の分は PDS を正とする
      clearViewerLikesCache();
      const state = await getPostInteractionState({ uri: ENTRY } as any, SELF, true);
      expect(state.viewerLike).toBeUndefined();
      expect(state.likeCount).toBe(1); // did:other だけ
    });
  });
});
