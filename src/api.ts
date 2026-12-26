import type { components } from './api.gen.ts';

type Paper = components['schemas']['Paper'];
type Note = components['schemas']['ProjectNote'];

// The vault consumes projections, not every field of the complete server entities.
export type DistariProject = Pick<components['schemas']['Project'], 'id' | 'name'>;
export type DistariPaper = Pick<Paper, 'id' | 'project_id' | 'title' | 'year' | 'doi' | 'updated_at'>
  & Partial<Record<'authors', Pick<NonNullable<Paper['authors']>[number], 'full_name'>[]>>
  & Partial<Record<'venue', Pick<NonNullable<Paper['venue']>, 'name'> | null>>
  & Partial<Record<'tags', Pick<NonNullable<Paper['tags']>[number], 'name'>[]>>;
export type DistariSummary = Partial<Pick<components['schemas']['Summary'],
  'overview' | 'methodology' | 'key_findings' | 'key_concepts' | 'limitations' | 'future_work'
  | 'contributions' | 'strengths' | 'weaknesses' | 'summarized_at'>>;
export type DistariNote = Pick<Note, 'id' | 'project_id' | 'file_id' | 'title' | 'body_md' | 'tags' | 'updated_at' | 'is_mine'>
  & Partial<Record<'citations', Pick<Note['citations'][number], 'file_id'>[]>>
  & Record<'links', Pick<Note['links'][number], 'kind' | 'id' | 'title'>[]>;

// This is the host transport's raw HTTP response, not an API JSON entity.
export interface ApiResponse {
  status: number;
  bytes?: ArrayBuffer;
  body: string;
  headers: Record<string, string>;
}

export type ApiTransport = (url: string, token: string) => Promise<ApiResponse>;

export function normalizeApiBase(value: string): string {
  const url = new URL(value.trim());
  const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(isLocal && url.protocol === 'http:')) ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Use an HTTPS API origin, or HTTP on localhost for development.');
  }
  return url.origin;
}

// The account limit refills within seconds; the bound only stops a limit that never clears.
const RATE_LIMIT_RETRIES = 30;
// Requests left for the person's other Distari apps, which share the account limit.
const RATE_LIMIT_RESERVE = 40;

export class DistariApi {
  private readonly base: string;
  private readonly token: string;
  private readonly transport: ApiTransport;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    base: string,
    token: string,
    transport: ApiTransport,
    sleep = (ms: number) => new Promise<void>((resolve) => { window.setTimeout(resolve, ms); }),
  ) {
    this.base = base;
    this.token = token;
    this.transport = transport;
    this.sleep = sleep;
  }

  /** A large library is one request per paper, so it has to wait out the account rate limit. */
  private async send(path: string): Promise<ApiResponse> {
    for (let attempt = 0; ; attempt += 1) {
      const response = await this.transport(`${this.base}/api/v1${path}`, this.token);
      const header = (name: string) => Object.entries(response.headers).find(([key]) => key.toLowerCase() === name)?.[1];
      if (response.status !== 429) {
        const left = /;r=(\d+)/.exec(header('ratelimit') ?? '')?.[1];
        // Four workers pausing two seconds each stay under the limit's refill of two a second.
        if (left && Number(left) < RATE_LIMIT_RESERVE) await this.sleep(2000);
        return response;
      }
      if (attempt === RATE_LIMIT_RETRIES) return response;
      const after = Number(header('retry-after'));
      await this.sleep(Math.min(after > 0 ? after : 1, 60) * 1000);
    }
  }

  private async get<T>(path: string, missingIsNull = false): Promise<T | null> {
    const response = await this.send(path);
    if (missingIsNull && response.status === 404) return null;
    if (response.status < 200 || response.status >= 300) {
      let message = `Distari API returned ${response.status}.`;
      try {
        const error = JSON.parse(response.body) as Partial<components['schemas']['ErrorEnvelope']>;
        if (error.error?.message) message = error.error.message;
      } catch { /* The response may not be JSON. */ }
      throw new Error(message);
    }
    return JSON.parse(response.body) as T;
  }

  async noteAsset(id: string): Promise<{ bytes: ArrayBuffer; extension: string }> {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('Invalid note image id.');
    const response = await this.send(`/note-assets/${id}`);
    const mime = Object.entries(response.headers).find(([key]) => key.toLowerCase() === 'content-type')?.[1]?.split(';')[0];
    const extension = ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif' } as Record<string, string>)[mime ?? ''];
    if (response.status !== 200 || !response.bytes || !extension || response.bytes.byteLength < 1 || response.bytes.byteLength > 10 * 1024 * 1024) throw new Error('Note image could not be downloaded. Retry sync; the note has not been replaced.');
    return { bytes: response.bytes, extension };
  }

  async projects(): Promise<DistariProject[]> {
    return (await this.get<DistariProject[]>('/projects')) ?? [];
  }

  async papers(projectId: string): Promise<DistariPaper[]> {
    const papers: DistariPaper[] = [];
    for (let page = 1; ; page += 1) {
      const result = await this.get<components['schemas']['PaperPage']>(`/papers?project_id=${encodeURIComponent(projectId)}&page=${page}&page_size=100`);
      if (!result) throw new Error('Paper list was empty.');
      papers.push(...result.papers);
      if (page >= result.pagination.total_pages || result.papers.length === 0) break;
    }
    return papers;
  }

  async summary(paperId: number): Promise<DistariSummary | null> {
    return this.get<DistariSummary>(`/papers/${paperId}/summary`, true);
  }

  async notes(projectId: string): Promise<DistariNote[]> {
    const notes: DistariNote[] = [];
    for (let offset = 0; ; offset += 200) {
      const page = await this.get<DistariNote[]>(
        `/projects/${encodeURIComponent(projectId)}/notes?limit=200&offset=${offset}`,
      );
      if (!page) throw new Error('Note list was empty.');
      notes.push(...page);
      if (page.length < 200) break;
    }
    return notes;
  }
}
