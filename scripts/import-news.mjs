import { execFileSync } from 'node:child_process';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { dateLabel, markdownLabel, parsePost } from './content.mjs';

import { seasonPosts, validateDeploymentTarget } from './season-news.mjs';

const shaPattern = /^[a-f0-9]{40}$/;
export function validateRecord(record, kind) {
  if (!shaPattern.test(record.commit) || !Number.isFinite(Date.parse(record.published))) throw new Error('Invalid publication revision/date');
  if (kind === 'release' && !/^v\d+\.\d+\.\d+$/.test(record.tag)) throw new Error('Invalid release tag');
  if (kind === 'deployment' && !/^[a-zA-Z0-9-]{1,100}$/.test(record.id)) throw new Error('Invalid deployment identity');
  if (kind === 'deployment') validateDeploymentTarget(record);
  if (record.previous && !shaPattern.test(record.previous)) throw new Error('Invalid previous revision');
}
export function playerChanges(log) {
  return log.split('\n').filter(Boolean).map(line => {
    const match = line.match(/^([a-f0-9]{40})\t(?:feat|fix|perf)(?:\(([^)]+)\))?!?: (.+)$/);
    return match && !['ci','build','deps','release','tooling','tests'].includes(match[2]) ? {commit:match[1],text:match[3]} : null;
  }).filter(Boolean);
}
export async function importNews(root, games) {
  const result = [];
  for (const file of (await readdir(join(root,'content/sources'))).filter(f=>f.endsWith('.json'))) {
    const subject = file.slice(0,-5), game = games[subject];
    const source = JSON.parse(await readFile(join(root,'content/sources',file),'utf8'));
    if (!game || source.repository !== game.repository || !/^unbought-games\/[a-z0-9-]+$/.test(source.repository)) throw new Error(`Unexpected source ${file}`);
    let publications = [];
    try { publications = await readdir(join(root,'content/publications',subject)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (const publication of publications.filter(f=>f.endsWith('.json'))) {
      const record = JSON.parse(await readFile(join(root,'content/publications',subject,publication),'utf8'));
      if (!['release','deployment'].includes(record.kind)) throw new Error('Unknown publication kind');
      source[record.kind === 'release' ? 'releases' : 'deployments'].push(record);
    }
    if (!source.deployments.length && !source.releases.length) continue;
    const cache = join(root,'.cache',subject);
    await mkdir(cache,{recursive:true});
    const git = (...args) => execFileSync('git',['-C',cache,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
    git('init','--bare','--quiet');
    git('config','remote.origin.url',`https://github.com/${source.repository}.git`);
    git('config','remote.origin.promisor','true');
    git('config','remote.origin.partialclonefilter','blob:none');
    const fetch = commit => {
      if (!shaPattern.test(commit)) throw new Error('Invalid revision');
      try { git('cat-file','-e',commit+'^{commit}'); }
      catch { git('fetch','--quiet','--filter=blob:none','origin',commit); }
    };
    // A coordinated numbered release owns the notes for its exact deployed build.
    // Keep both publication records, but expose one post and one RSS item.
    const releasedCommits = new Set(source.releases.map(record => record.commit));
    for (const record of source.deployments) {
      validateRecord(record,'deployment');
      if (record.withdrawn === true) continue;
      const seasonal = record.source_branch?.startsWith('prod/');
      if (!seasonal && releasedCommits.has(record.commit)) continue;
      if (!record.previous) continue; // Establishing a baseline must not announce the entire repository history.
      fetch(record.commit);
      fetch(record.previous);
      if (seasonal) {
        // A newly forked target can diverge from the last pre-cutover deployment.
        // A rollback (current is an ancestor of previous) never announces a delta.
        const base = git('merge-base', record.previous, record.commit);
        if (base !== record.commit) result.push(...seasonPosts(git, subject, game, record));
        continue;
      }
      try { git('merge-base','--is-ancestor',record.previous,record.commit); }
      catch { continue; } // A rollback is not a new feature announcement.
      const editorialPath = 'docs/news/excluded-commits.json';
      const hasEditorial = git('ls-tree','--name-only',record.commit,'--',editorialPath) === editorialPath;
      const excluded = hasEditorial ? JSON.parse(git('show',`${record.commit}:${editorialPath}`)) : [];
      if (!Array.isArray(excluded) || excluded.some(sha => typeof sha !== 'string' || !shaPattern.test(sha))) throw new Error('Invalid excluded news commits');
      const changes = playerChanges(git('log','--first-parent','--format=%H%x09%s',`${record.previous}..${record.commit}`)).filter(change => !excluded.includes(change.commit));
      if (!changes.length) continue;
      const id = `${subject}-update-${record.id}`;
      const location = record.universe_name ? 'in ' + record.universe_name : 'on the official ' + game.name + ' server';
      const post = {
        id,title:`${game.name} update · ${new Date(record.published).toISOString().slice(0,16).replace('T',' ') + ' UTC'}`,
        summary:changes.length === 1 ? changes[0].text : `${changes.length} changes are live ${record.universe_name ? 'in ' + record.universe_name : 'on the official server'}.`,
        date:record.published,subject,kind:'patch',template:'release',
        body:`These changes are live ${markdownLabel(location)}. Official-server updates are published independently of numbered open-source releases.\n\n## Changes\n\n${changes.map(c=>`- ${markdownLabel(c.text)} ([commit](https://github.com/${source.repository}/commit/${c.commit}))`).join('\n')}\n`,
      };
      result.push({...post,id,subject,kind:'patch',date:record.published,source:`https://github.com/${source.repository}/commit/${record.commit}`});
    }
    for (const record of source.releases) {
      validateRecord(record,'release'); fetch(record.commit);
      if (git('rev-parse',record.commit+'^{commit}') !== record.commit) throw new Error('Source revision mismatch');
      const post = parsePost(git('show',`${record.commit}:docs/news/releases/${record.tag}.md`),record.tag);
      if (post.draft || post.kind !== 'release' || post.subject !== subject || post.version !== record.tag.slice(1)) throw new Error(`Release metadata mismatch: ${record.tag}`);
      const deployed = source.deployments.find(deployment => deployment.commit === record.commit && !deployment.source_branch?.startsWith('prod/'));
      if (deployed) {
        post.body = `${markdownLabel(deployed.universe_name || 'The official ' + game.name + ' server')} deployed ${record.tag} on ${dateLabel(deployed.published)}.\n\n${post.body}`;
      }
      result.push({...post,date:record.published,source:`https://github.com/${source.repository}/releases/tag/${record.tag}`});
    }
  }
  return result;
}
