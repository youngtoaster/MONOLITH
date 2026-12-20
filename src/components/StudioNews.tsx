import { useState } from 'react';
import { ArrowUpRight, Bug, ChevronRight, Globe, History, MessageCircle, RefreshCw } from 'lucide-react';
import pkg from '../../package.json';
import { engineBridge } from '../engine/tauriBridge';
import { github, reportUrl } from '../utils/studioNews';
import { useStudioNews } from './useStudioNews';
import { MONOLITH_WEBSITE, openMonolithDiscord, openMonolithWebsite } from './RiffCommunity';
import './studio-news.css';

export function StudioNews() {
  const { data, checked, pending, failed, refresh } = useStudioNews();
  const [reporting, setReporting] = useState(false);
  const [title, setTitle] = useState('');
  const [details, setDetails] = useState('');
  const [error, setError] = useState('');
  const open = async (url: string) => {
    setError('');
    try { await engineBridge.openExternalUrl(url); }
    catch { setError('Could not open your browser. Visit ' + github + '/issues or try again.'); }
  };
  const latest = data.releases[0];
  const date = checked.posts && new Date(checked.posts).toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });
  const url = reportUrl(title, details, pkg.version);

  return <section className="studio-news" aria-label="Announcements">
    <div className="news-tools">
      <span role="status">{pending ? 'Checking GitHub…' : failed.length
        ? 'Could not refresh ' + failed.join(', ') + '. Showing available information.'
        : date ? 'Announcements checked ' + date : 'Bundled announcements'}</span>
      <button disabled={pending} onClick={() => void refresh(true)}><RefreshCw size={14}/>Refresh</button>
    </div>
    {error && <p role="alert">{error}</p>}
    <div className="news-grid">
      <div className="news-column">
        {data.posts.map((post, index) => index === 0 ?
          <article className="news-feature" key={post.title}>
            <span>Studio news</span><h2>{post.title}</h2><p>{post.body}</p>
            <div className="flex flex-wrap gap-x-2">
              <button type="button" title={MONOLITH_WEBSITE} onClick={openMonolithWebsite}><Globe size={16}/>Visit website<ArrowUpRight size={14}/></button>
              <button type="button" onClick={openMonolithDiscord}><MessageCircle size={16}/>Join Discord<ArrowUpRight size={14}/></button>
            </div>
          </article> :
          <details className="news-post" key={index}>
            <summary><ChevronRight size={15}/>{post.title}</summary><p>{post.body}</p>
          </details>)}
        <section className="news-panel" aria-label="Updates and changelog">
          <h3><History size={18}/>Updates &amp; changelog</h3>
          <p>Installed v{pkg.version}{checked.releases && latest ? ' · Latest ' + latest.tag : ' · Included notes'}</p>
          {data.releases.map((release, index) =>
            <details key={release.tag} open={index === 0}>
              <summary><ChevronRight size={15}/>{release.tag}<time>{release.date}</time></summary>
              <p>{release.body.replace(/\*\*/g, '').replace(/^- /gm, '• ') || 'See release details on GitHub.'}</p>
              <button onClick={() => void open(github + '/releases/tag/' + release.tag)}>View release<ArrowUpRight size={14}/></button>
            </details>)}
          <button onClick={() => void open(github + '/releases')}>All releases<ArrowUpRight size={14}/></button>
        </section>
      </div>
      <div className="news-column">
        <section className="news-panel" aria-label="Bug reports">
          <h3><Bug size={18}/>Known &amp; reported bugs</h3>
          <p>Recent open reports from GitHub Issues</p>
          <button className="news-primary" onClick={() => setReporting(!reporting)} aria-expanded={reporting}>
            {reporting ? 'Close report form' : 'Report a bug'}
          </button>
          {reporting && <form onSubmit={event => {
            event.preventDefault();
            if (title.trim() && details.trim() && url.length <= 1900) void open(url);
          }}>
            <label>Summary<input autoFocus required maxLength={100} value={title}
              onChange={e => setTitle(e.target.value)} placeholder="What went wrong?"/></label>
            <label>Steps and result<textarea required rows={5} maxLength={1000} value={details}
              onChange={e => setDetails(e.target.value)} placeholder="What did you do, what did you expect and what happened?"/></label>
            <p>Review and submit on GitHub. Sign-in is required. Reports are public. Leave out private files, paths and account details.</p>
            {url.length > 1900 && <p role="alert">Shorten your draft. You can add more on GitHub.</p>}
            <button className="news-primary" disabled={!title.trim() || !details.trim() || url.length > 1900}>
              Review on GitHub<ArrowUpRight size={14}/>
            </button>
          </form>}
          {data.reports.length ? data.reports.map(issue =>
            <button key={issue.number} className="news-issue" onClick={() => void open(github + '/issues/' + issue.number)}>
              <small>{issue.confirmed ? 'Known' : 'Reported'} · #{issue.number}</small>
              {issue.title}
            </button>) : <p className="news-empty">{checked.reports ? 'No recent open bug reports.' :
              pending ? 'Looking for reports…' : 'Reports unavailable. Check GitHub for open issues.'}</p>}
          <button onClick={() => void open(github + '/issues')}>All issues<ArrowUpRight size={14}/></button>
        </section>
        <p className="news-info">Checks GitHub while this tab is visible. Announcements refresh every 2 minutes, releases and reports every 6 minutes.</p>
      </div>
    </div>
  </section>;
}
