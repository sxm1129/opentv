import { createHmac } from 'node:crypto';
import { BRAND, resolveGitHubRepository } from '../../shared/brand.ts';
import { platforms, type Manifest } from './manifest.ts';

// Reject the whole item before editing identifiers or shortening the text. A
// match inside a Markdown destination must never leave a partial internal URL.
// Cover bare hostnames as well as Markdown destinations without enumerating
// private service domains in the public repository.
const privateLink = /(?<![\w.-])(?:[\w-]+\.)*(?:[\w-]+\.(?:net|space|invalid)|linear\.app)(?![\w-]|\.[\w-])/i;
const githubEngineering = /\bgithub\.com\/[\w.-]+\/[\w.-]+\/(?:pulls?|issues|commits?|compare|runs|actions)\b/i;

const publicUrl = /(https?:\/\/[^\s<>，。！？、]+)/gi;

function removeReferences(text: string) {
  return text
    .replace(/(?<![\w-])(?:OPEND|OPENTV|TV|BUG)-\d+\b/gi, '')
    .replace(/\bPR\s*#?\d+\b|\bActions\s+run\s*#?\d+\b|\brun(?:\s*#\d+|\s+\d{5,})\b/gi, '')
    .replace(/(?<![\w#])#(\d+)\b/g, (token, digits: string, offset: number, line: string) => {
      // Six/eight digit colors and numbered tracks or shots are user-facing.
      if ([6, 8].includes(digits.length) || /(?:轨道|镜头|场景|track|shot|scene|颜色|背景色)\s*$/i.test(line.slice(0, offset))) return token;
      return '';
    })
    .replace(/(?:\bcommit\s+)?(?<!#)\b([\da-f]{40}|[\da-f]{7,12})\b/gi, (token, hex: string) => {
      // Abbreviations must contain both a digit and a letter to distinguish
      // them from numbers, dates and words like "defaced".
      return /^commit\s/i.test(token) || hex.length === 40 || (/\d/.test(hex) && /[a-f]/i.test(hex)) ? '' : token;
    })
    .replace(/\*\*\s*\*\*|`\s*`/g, '')
    .replace(/\(\s*\)|（\s*）/g, '');
}

function cleanItem(text: string) {
  if (privateLink.test(text) || githubEngineering.test(text)) return '';
  const label = text
    .replace(/<\/?[a-z][\w-]*(?:\s[^>]*)?\/?>/gi, '')
    .replace(/!?\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, '$1');
  // Keep public URLs intact even when their paths resemble a short commit.
  const cleaned = label.split(publicUrl)
    .map((part, index) => index % 2 ? part : removeReferences(part)).join('')
    .replace(/\s+([，。！？,.!?])/g, '$1')
    .replace(/\s+/g, ' ').trim();
  return /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(cleaned) ? cleaned : '';
}

function withoutCodeBlocks(body: string) {
  let fence = '';
  return body.split(/\r?\n/).filter(line => {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (!marker) return !fence;
    if (!fence) fence = marker[1];
    else if (marker[1].startsWith(fence) && !marker[2].trim()) fence = '';
    return false;
  }).join('\n');
}

function releaseItems(notes: string, requireSummary: boolean) {
  const body = withoutCodeBlocks(notes);
  const summary = /<!--\s*feishu-summary\s*-->([\s\S]*?)<!--\s*\/feishu-summary\s*-->/.exec(body);
  const bullet = /^\s*(?:[-*+]|\d+[.)])\s+(.+)/;
  if (summary) {
    const curated = summary[1].split('\n').map(line => cleanItem(bullet.exec(line)?.[1] ?? '')).filter(Boolean);
    if (curated.length) return curated;
  }

  if (requireSummary) throw new Error('Missing or empty feishu-summary in stable release notes');
  const chinese: string[] = [];
  const english: string[] = [];
  let section: string[] | undefined;
  const fallback = summary ? body.replace(summary[0], '') : body;
  for (const line of fallback.split('\n')) {
    const heading = /^#{1,6}\s+(.+)/.exec(line)?.[1].replace(/\s+#+\s*$/, '').trim();
    if (heading) {
      if (/^(新功能与改进|问题修复)$/.test(heading)) section = chinese;
      else if (/^(what['’]s new|fixes)$/i.test(heading)) section = english;
      else section = undefined;
      continue;
    }
    if (!section) continue;
    const lead = /^\*\*(.+?)\*\*/.exec(bullet.exec(line)?.[1] ?? '')?.[1];
    const item = lead && cleanItem(lead);
    if (item) section.push(item);
  }
  // Bilingual notes repeat the same list. Keep the Chinese version when available.
  return chinese.length ? chinese : english;
}

const graphemes = new Intl.Segmenter('zh', { granularity: 'grapheme' });

export function highlights(body: string, releaseUrl: string, requireSummary = false) {
  const items = releaseItems(body, requireSummary);
  let truncated = items.length > 6;
  const lines = items.slice(0, 6).map(item => {
    // Remove inline formatting before truncation so it cannot span other bullets.
    const plain = item.replace(/\*\*|`/g, '');
    const chars = Array.from(graphemes.segment(plain), part => part.segment);
    if (chars.length <= 60) return '- ' + item;
    truncated = true;
    let prefix = chars.slice(0, 59).join('');
    for (const url of plain.matchAll(publicUrl)) {
      if (url.index < prefix.length && url.index + url[0].length > prefix.length) {
        prefix = prefix.slice(0, url.index);
        break;
      }
    }
    prefix = prefix.trimEnd();
    return prefix ? '- ' + prefix + '…' : '';
  }).filter(Boolean);
  if (requireSummary && !lines.length) throw new Error('No displayable feishu-summary items');
  if (requireSummary || truncated || !lines.length) lines.push(`[查看完整说明](${releaseUrl})`);
  return ['**本次更新**', ...lines].join('\n');
}

export function buildCard(
  manifest: Manifest, synced: boolean, body: string | null = null, rollbackFrom?: string, mirrorBase?: string,
  env: NodeJS.ProcessEnv = {},
) {
  const { version, tag, channel, files } = manifest;
  const test = channel === 'test';
  const title = rollbackFrom
    ? `${BRAND.displayName} ${channel} 已回滚 ${rollbackFrom} → ${version}`
    : `${BRAND.displayName} v${version}${test ? ' 测试版' : ''} 已发布`;
  const releases = `https://github.com/${resolveGitHubRepository(env)}/releases`;
  const releaseUrl = `${releases}/tag/${tag}`;
  const base = mirrorBase?.trim();
  const mirror = base && /^https:\/\/[\w.-]+(?:\/[\w.-]+)*\/?$/.test(base)
    ? `${base.replace(/\/$/, '')}/${test ? 'prerelease' : 'stable'}/${version}` : undefined;
  if (base && !mirror) console.warn('Invalid OPENTV_MIRROR_URL. Omitting mirror links.');
  const markdown = (content: string) => ({ tag: 'markdown', content });
  const mirrors: string[] = [];
  const buttons = platforms.flatMap(({ id, label }) => {
    const file = files.find(f => f.platform === id);
    if (!file) return [];
    const url = synced ? file.url : `${releases}/download/${tag}/${file.name}`;
    if (mirror) mirrors.push(`[${label}](${mirror}/${file.name})`);
    return {
      tag: 'button', text: { tag: 'plain_text', content: label },
      type: id === 'mac-arm64' ? 'primary_filled' : 'default', width: 'fill',
      icon: { tag: 'standard_icon', token: 'download_outlined' },
      behaviors: [{ type: 'open_url', default_url: url, pc_url: url, ios_url: url, android_url: url }],
    };
  });
  mirrors.push(`[GitHub 发布页](${releaseUrl})`);
  return {
    msg_type: 'interactive',
    card: {
      schema: '2.0',
      config: { summary: { content: title } },
      header: { template: rollbackFrom ? 'red' : test ? 'blue' : 'green', title: { tag: 'plain_text', content: title } },
      body: {
        direction: 'vertical',
        elements: [
          markdown(rollbackFrom ? '已停止推送问题版本。已升级用户请等待更高版本的修复包。' : highlights(body ?? '', releaseUrl)),
          ...buttons,
          ...(test ? [markdown('支持自动更新的测试版仅接收测试渠道更新。旧版请手动安装一次。')] : []),
          {
            ...markdown((mirror ? '内网镜像下载 ' : '') + mirrors.join(' · ')),
            text_size: 'notation',
          },
        ],
      },
    },
  };
}

export async function send(card: ReturnType<typeof buildCard>, webhook: string, secret?: string) {
  if (!/^https:\/\/open\.(feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/[\w-]+$/.test(webhook)) {
    throw new Error('Invalid Feishu webhook');
  }
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = secret ? {
    timestamp, sign: createHmac('sha256', `${timestamp}\n${secret}`).digest('base64'),
  } : {};
  const response = await fetch(webhook, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error',
    body: JSON.stringify({ ...card, ...signature }), signal: AbortSignal.timeout(15_000),
  }).catch(() => { throw new Error('Feishu request failed'); });
  const result = await response.json().catch(() => null); // fail-open: closed fallback treats non-JSON response as rejected card
  if (!response.ok || (result?.code ?? result?.StatusCode) !== 0) {
    throw new Error(`Feishu rejected card (HTTP ${response.status})`);
  }
}
