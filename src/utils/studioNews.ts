export const repo = 'youngtoaster/MONOLITH';
export const github = 'https://github.com/' + repo;
export const api = 'https://api.github.com/repos/' + repo;

export type Post = { title: string; body: string };
export type Release = { tag: string; body: string; date: string };
export type Report = { number: number; title: string; confirmed: boolean };

export function parsePosts(text: string): Post[] {
  return text.split(/^##[ \t]+/m).slice(1, 11).map(section => {
    const [title, ...lines] = section.split(/\r?\n/);
    return { title: title.trim().slice(0, 140), body: lines.join('\n').trim().slice(0, 2400) };
  }).filter(post => post.title && post.body);
}

export function parseReleases(data: unknown): Release[] {
  if (!Array.isArray(data)) throw new Error('Invalid releases');
  return data.filter(r => !r?.draft && !r?.prerelease && typeof r?.tag_name === 'string'
    && /^v?\d+\.\d+\.\d+$/.test(r.tag_name)).slice(0, 5).map(r => ({
    tag: r.tag_name, body: String(r.body ?? '').slice(0, 8000),
    date: String(r.published_at ?? '').slice(0, 10),
  }));
}

export function parseReports(data: unknown): Report[] {
  if (!Array.isArray(data)) throw new Error('Invalid reports');
  return data.flatMap(issue => {
    if (issue?.pull_request || issue?.state !== 'open' || !Number.isSafeInteger(issue.number)
      || typeof issue.title !== 'string') return [];
    const confirmed = Array.isArray(issue.labels) && issue.labels.some((label: {name?: string}) =>
      label?.name?.toLowerCase() === 'bug');
    if (!confirmed && !/^\[bug\]/i.test(issue.title)) return [];
    return [{ number: issue.number, title: issue.title.replace(/^\[bug\]\s*/i, '').slice(0, 180), confirmed }];
  }).sort((a, b) => Number(b.confirmed) - Number(a.confirmed)).slice(0, 20);
}

export function reportUrl(title: string, details: string, version: string) {
  const params = new URLSearchParams({
    title: '[Bug] ' + title.trim(),
    body: 'MONOLITH v' + version + '\n\n' + details.trim(),
  });
  return github + '/issues/new?' + params.toString();
}
