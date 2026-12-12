import { completeWithImage } from '@/lib/ai/llm';
import { deepgramKey } from '@/lib/media/tts';
import { noteFine, noteProblem } from '@/lib/engine/problems';

/* What leads send on WhatsApp that is not typed.
 *
 * ManyChat does not pass a voice note, photo or sticker on: it keeps the file
 * and puts its link where typed text goes (Last Text Input). So a message that
 * is nothing but one https link to an audio, picture or other file is what
 * they sent, not something they typed.
 *
 * A voice note is written out by Deepgram, which fetches it from that link
 * itself (Nova-3, multilingual: English, Afrikaans, isiZulu, isiXhosa and
 * more, also mixed in one sentence). A picture or sticker is looked at once
 * by the AI (Anthropic fetches it), which says in a line what it shows. The
 * agent reads that in place of the link, and always answers in English.
 * Nothing is downloaded to this server, so a link can never make it fetch
 * anything. A video or document cannot be read: the agent says the team will
 * look, and the team is told. */

export type MediaKind = 'voice' | 'picture' | 'sticker' | 'video' | 'file';
export interface Media { kind: MediaKind; url: string; ext: string }

const AUDIO = /^(ogg|oga|opus|mp3|m4a|aac|amr|wav|weba)$/;
const PICTURE = /^(jpe?g|png|gif|heic)$/;
const VIDEO = /^(mp4|3gp|mov|webm|mkv)$/;
const FILE = /^(pdf|docx?|xlsx?|pptx?|txt|csv|rtf|odt|zip)$/;

/** The file a message is, when ManyChat passed one (the whole message is one https link to a file). Null for typed text. */
export function mediaIn(text: string): Media | null {
  const t = String(text || '').trim();
  if (t.length > 1500 || !/^https:\/\/\S+$/i.test(t)) return null;
  let u: URL;
  try { u = new URL(t); } catch { return null; }
  if (u.username || u.password || /^localhost$|^[\d.]+$|^\[/i.test(u.hostname) || !u.hostname.includes('.')) return null;
  const ext = (/\.([a-z0-9]{2,5})$/i.exec(u.pathname)?.[1] || '').toLowerCase();
  // WhatsApp stickers are WebP; photos arrive as JPEG.
  const kind: MediaKind | null = AUDIO.test(ext) ? 'voice' : ext === 'webp' ? 'sticker' : PICTURE.test(ext) ? 'picture' : VIDEO.test(ext) ? 'video' : FILE.test(ext) ? 'file' : null;
  return kind ? { kind, url: u.toString(), ext } : null;
}

const SA_LANGUAGES: Record<string, string> = {
  en: 'English', af: 'Afrikaans', zu: 'isiZulu', xh: 'isiXhosa', st: 'Sesotho', tn: 'Setswana', nso: 'Sepedi',
  ts: 'Xitsonga', ve: 'Tshivenda', ss: 'siSwati', nr: 'isiNdebele', sw: 'Swahili', sn: 'Shona', pt: 'Portuguese', fr: 'French',
};
function languageName(code: string): string {
  const base = code.toLowerCase().split('-')[0];
  if (SA_LANGUAGES[base]) return SA_LANGUAGES[base];
  try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(base) || base; } catch { return base; }
}
const list = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);

/** What they said, without the voice-note label in front: "stop" said in a voice note is a stop too. */
export const spokenWords = (text: string) => String(text || '').replace(/^\[Voice note[^\]]*\]\s*/, '');

export interface Heard { text: string; languages: string[]; confidence: number; seconds: number }

/** The languages Deepgram listens for first: the ones South Africans mix most (all in Nova-3's multilingual set). */
const HINTS = ['en', 'af', 'zu', 'xh'];

/** A voice note, written out by Deepgram from its link. Throws when Deepgram cannot (the reason is safe to show). */
export async function transcribe(url: string, key = deepgramKey(), timeoutMs = 60_000): Promise<Heard> {
  if (!key) throw new Error('No Deepgram key on the server (DEEPGRAM_API_KEY)');
  const model = process.env.DEEPGRAM_STT_MODEL?.trim() || 'nova-3';
  const call = (hints: boolean) => {
    const q = new URLSearchParams({ model, language: 'multi', smart_format: 'true' });
    if (hints) for (const h of HINTS) q.append('language_hint', h);
    return fetch(`https://api.deepgram.com/v1/listen?${q}`, {
      method: 'POST',
      headers: { Authorization: `Token ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  };
  let res = await call(true);
  // A model that does not take the hints still writes the note out without them.
  if (res.status === 400) res = await call(false);
  if (!res.ok) {
    const said = await res.text().catch(() => '');
    const why = /"(?:err_msg|message|error)"\s*:\s*"([^"]{1,160})"/.exec(said)?.[1];
    throw Object.assign(new Error(`Deepgram answered ${res.status}${why ? `: ${why}` : ''}`), { status: res.status });
  }
  const j = await res.json() as { metadata?: { duration?: number }; results?: { channels?: { alternatives?: { transcript?: string; confidence?: number; languages?: unknown[] }[] }[] } };
  const alt = j?.results?.channels?.[0]?.alternatives?.[0] || {};
  return {
    text: String(alt.transcript || '').replace(/\s+/g, ' ').trim().slice(0, 1400),
    languages: Array.isArray(alt.languages) ? alt.languages.filter((x): x is string => typeof x === 'string' && /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(x)) : [],
    confidence: Number(alt.confidence) || 0,
    seconds: Math.round(Number(j?.metadata?.duration) || 0),
  };
}

const LOOK = `You look at something a person sent an admissions consultant on WhatsApp and say in one short sentence what it is, so the consultant can answer them. A sticker or emoji picture: say what it expresses (for example "a thumbs up", "laughing", "thank you"). A screenshot or photo of a document: say what kind it is and copy any question or message written on it, but never copy ID numbers, account or card numbers, or other personal numbers. Plain text only, no preamble.`;

/** What they sent, for the agent and the chat's history, in place of the link; and a line for the activity log. */
export async function readMedia(m: Media, tenantId: string, now = Date.now()): Promise<{ text: string; log: string }> {
  if (m.kind === 'voice') {
    try {
      const h = await transcribe(m.url);
      noteFine('voice_notes', tenantId, now);
      const spoken = [...new Set(h.languages.map(languageName))];
      const lang = spoken.some((x) => x !== 'English') ? ` in ${list(spoken)}` : '';
      const bits = [h.seconds ? `${h.seconds} s` : '', lang ? list(spoken) : ''].filter(Boolean).join(', ');
      const note = `a voice note${bits ? ` (${bits})` : ''}`;
      if (!h.text) return { text: '(They sent a voice note, but no words could be made out in it.)', log: `${note} with no words that could be made out` };
      const unsure = h.confidence && h.confidence < 0.6 ? '; some words may be wrong' : '';
      return { text: `[Voice note${lang}, written out by machine${unsure}] ${h.text}`, log: `${note}, written out for the answer` };
    } catch (e) {
      const err = e as Error & { status?: number };
      noteProblem('voice_notes', { why: err.message || 'no answer', sure: !deepgramKey() || err.status === 401 || err.status === 402 || err.status === 403 }, tenantId, now);
      return { text: '(They sent a voice note, which could not be listened to here just now.)', log: `a voice note that could not be written out (${err.message || 'no answer'})` };
    }
  }
  if (m.kind === 'picture' || m.kind === 'sticker') {
    const what = m.kind === 'sticker' ? 'Sticker' : 'Picture';
    const said = await completeWithImage({ system: LOOK, prompt: m.kind === 'sticker' ? 'This is a WhatsApp sticker.' : 'This is a photo, picture or screenshot.', url: m.url, timeoutMs: 30_000 }).catch(() => null);
    const line = String(said || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    if (line) return { text: `[${what}: ${line}]`, log: `a ${what.toLowerCase()}, looked at for the answer` };
    return { text: m.kind === 'sticker' ? '(They sent a sticker.)' : '(They sent a picture, which could not be looked at here.)', log: `a ${what.toLowerCase()} that could not be looked at` };
  }
  const kind = m.kind === 'video' ? 'a video' : `a file (${m.ext.toUpperCase()})`;
  return { text: `(They sent ${kind}. It cannot be opened here; the team has been told to look at it in the chat.)`, log: `${kind}, which the team was told to look at` };
}
