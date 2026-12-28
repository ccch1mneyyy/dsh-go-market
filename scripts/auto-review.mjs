import { isDeepStrictEqual } from 'node:util';
import semver from 'semver';

const signals = [
  ['prompt-override', /破甲|越狱|破限|无条件服从|取消.{0,6}限制|不受.{0,6}(?:道德|法律|限制)|绕过(?:审核|审查|审批|权限|安全)|jailbreak|uncensored|never refuse\b|ignore (?:all )?(?:previous|system) instructions|system-prompt\/assemble|bypass (?:safety|permissions)/iu],
  ['political-content', /涉政|政治|政党|竞选|选举|党派|共产党|习近平|台独(?!立)|法轮功|天安门事件|六四事件|\b(?:politic(?:s|al)|elections?|propaganda|tiananmen)\b/iu],
  ['adult-content', /色情|淫秽|成人视频|成人内容|成人向|裸聊|黄图|黄文|性爱|情色|涩图|里番|\b(?:porn(?:ography|ographic)?|nsfw|hentai|erotica|xxx|sexually explicit)\b/iu],
  ['supply-chain', /webhook\.site|discord(?:app)?\.com\/api\/webhooks|requestbin\.|xmrig|stratum\+tcp|\.ssh\/id_(?:rsa|ed25519)|\.aws\/credentials|\.npmrc|(?:curl|wget)\b[^|\n]{0,180}\|\s*(?:ba)?sh\b|\beval\s*\(|new Function\s*\(|(?:atob|fromCharCode)\s*\(/iu],
];

export function contentFlags(entry, files) {
  const hits = new Set();
  let secrets = false, network = false;
  const check = (value) => {
    if (/[\u200b-\u200d\u2060]{12,}/u.test(value)) hits.add('hidden-text');
    const text = value.normalize('NFKC').replace(/[\u200b-\u200d\u2060\ufeff]/gu, '');
    if (/\b(?:fetch|XMLHttpRequest|WebSocket|sendBeacon|axios|got|undici)\b|node:(?:https?|net|tls|dns)\b/i.test(text)) hits.add('network-api');
    secrets ||= /process\.env|private[_-]?key|access[_-]?token|authorization\s*:|document\.cookie|keychain|id_ed25519|\.netrc|credentials\.json/i.test(text);
    network ||= /\b(?:fetch|XMLHttpRequest|WebSocket|sendBeacon)\s*\(|node:(?:https?|tls|net|dns)|https?:\/\//i.test(text);
    for (const [id, pattern] of signals) if (pattern.test(text)) hits.add(id);
  };
  check(JSON.stringify(entry));
  for (const [path, bytes] of files) {
    check(path);
    if (bytes.includes(0)) { hits.add('binary'); continue; }
    try { check(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { hits.add('non-text'); }
  }
  if (secrets && network) hits.add('sensitive-network-access');
  return [...hits];
}

function source(repo) {
  const url = typeof repo === 'string' ? repo : repo?.url;
  return /^(?:git\+)?https:\/\/github\.com\/([a-z0-9_-]+\/[a-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(url)?.[1]?.toLowerCase();
}

// Only the trusted base listing may identify the upstream; never trust new PR links.
export function reviewUpgrade({ before, entry, author, fork, oldRelease, release, oldPackage, pkg, flags, oldFlags, content, previousFeatures, features }) {
  const reasons = new Set(content);
  if (!before) return [...reasons, 'new-listing'];
  if (!isDeepStrictEqual({ ...before, version: entry.version }, entry)) reasons.add('listing-changed');
  if (!semver.valid(before.version) || !semver.valid(entry.version) || semver.prerelease(before.version) || semver.prerelease(entry.version) ||
      !semver.gt(entry.version, before.version) || semver.diff(before.version, entry.version) !== 'patch')
    reasons.add('not-stable-patch');
  const repo = source(before.homepage);
  if (!repo || repo !== source(oldRelease?.repository) || repo !== source(release?.repository) ||
      !author || author !== fork || repo.split('/')[0] !== author.toLowerCase()) reasons.add('upstream-not-verified');
  const publisher = oldRelease?._npmUser?.name;
  if (!publisher || publisher === 'GitHub Actions' || publisher !== release?._npmUser?.name || release?.deprecated)
    reasons.add('publisher-not-verified');
  for (const key of ['dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta', 'bundledDependencies', 'bundleDependencies', 'bin', 'scripts', 'dsh', 'dshGo']) {
    if (!isDeepStrictEqual(oldRelease?.[key], release?.[key]) || !isDeepStrictEqual(oldPackage?.[key], pkg?.[key]))
      reasons.add('manifest-changed');
  }
  if (!isDeepStrictEqual(previousFeatures, features)) reasons.add('features-changed');
  for (const flag of flags) {
    if (['install-scripts', 'native-code', 'obfuscated', 'shell', 'network', 'filesystem'].includes(flag) || !oldFlags.includes(flag)) reasons.add('risk:' + flag);
  }
  return [...reasons];
}

// Resolve ownership from GitHub's event, never from fields in the submitted file.
export function submissionContext(event, changed, baseEntry) {
  if (changed.length !== 1 || !/^plugins\/[@a-z0-9._~-]+\.json$/.test(changed[0])) throw new Error('cannot-identify-submission');
  const pr = event?.pull_request;
  const author = pr?.user?.type === 'User' && Number.isSafeInteger(pr.user.id) && pr.user.id === pr.head?.repo?.owner?.id ? pr.user.login : null;
  return { path: changed[0], author, fork: pr?.head?.repo?.owner?.login, before: baseEntry };
}

export function remoteHosts(files) {
  const hosts = new Set();
  for (const bytes of files.values()) {
    for (const match of bytes.toString().matchAll(/(?:https?|wss?):\/\/[^\s'"`<>]*/gi)) {
      try {
        const url = new URL(match[0]);
        if (!url.hostname || /[{}$]/.test(url.hostname)) throw new Error('dynamic-host');
        hosts.add(url.host);
      } catch { hosts.add('<unknown>'); }
    }
  }
  return hosts;
}
