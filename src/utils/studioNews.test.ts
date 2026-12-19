import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePosts, parseReleases, parseReports, reportUrl } from './studioNews';

test('announcement headings preserve Unicode and ordered multiline plain text', () => {
  assert.deepEqual(parsePosts('# News\r\n## Mix → 1\r\nA\r\nB\r\n## Empty\n## Next\nC'), [
    {title: 'Mix → 1', body: 'A\nB'}, {title: 'Next', body: 'C'},
  ]);
  assert.deepEqual(parsePosts('broken'), []);
});
test('stable release links only use version tags', () => {
  assert.deepEqual(parseReleases([
    {tag_name:'v1.0.1', draft:true}, {tag_name:'v1.0.2', prerelease:true},
    {tag_name:'../../other'}, {tag_name:'v3.3.58', body:'Notes'},
  ]), [{tag:'v3.3.58', body:'Notes', date:''}]);
});
test('known issues precede unconfirmed reports and exclude closed bugs, requests and PRs', () => {
  const report = {state:'open', number:3, title:'[Bug] Recording'};
  const known = {...report, number:2, title:'Mixer', labels:[{name:'bug'}]};
  assert.deepEqual(parseReports([report, known, {...report, pull_request:{}},
    {...known, state:'closed'}, {...report, title:'Feature request'}]), [
    {number:2, title:'Mixer', confirmed:true}, {number:3, title:'Recording', confirmed:false},
  ]);
});
test('draft body stays inside a single public GitHub issue URL', () => {
  const url = new URL(reportUrl(' A & B ', 'a\nb? #1 &assignee=me', '3.3.58'));
  assert.equal(url.origin + url.pathname, 'https://github.com/youngtoaster/MONOLITH/issues/new');
  assert.deepEqual([...url.searchParams], [
    ['title','[Bug] A & B'], ['body','MONOLITH v3.3.58\n\na\nb? #1 &assignee=me'],
  ]);
});
