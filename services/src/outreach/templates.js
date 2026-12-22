import { formatDate } from './evidence.js';

/**
 * Step 3 of an outreach email: writing it. These are the reviewed message templates: the drafter when
 * no LLM gateway is configured, and the fallback when an AI draft fails the quality check (design
 * 7.5). They are written only from the evidence pack, in English or Hindi, in plain text: no tracking
 * pixel, no images, and three links only: the company's page, the unsubscribe link, and the sender's
 * own website in the signature (so a founder can check who is writing; the quality check allows that
 * one and no other).
 *
 * An email is about the founder's business: what it is registered to do, the one or two schemes that
 * may fit it and what they bring, the first step, what we would do, and one question. It never lists
 * filing dates; those are on the company's page and in the reminders a founder asks for.
 *
 * {{page_url}} and {{unsubscribe_url}} stay as placeholders in the draft a person approves; the
 * sender fills them in with the company's own unguessable links at the moment of sending.
 *
 * Tone rules, also enforced by the quality check: a scheme "may fit", never "you qualify"; never that
 * a filing was missed, never a threat, never urgency, never a claim to speak for the government.
 */

export const TEMPLATE_VERSION = 'templates-v3';   // v3: about the business and the schemes that may fit it, no longer a list of filing dates
export const PAGE_URL = '{{page_url}}';
export const UNSUBSCRIBE_URL = '{{unsubscribe_url}}';

function signature(sender, org) {
  return [sender.name, sender.title ? `${sender.title}, ${org.name}` : org.name, org.website].filter(Boolean).join('\n');
}

/** The name without its legal form, the way people say it: "Vezras Technologies". */
export const shortName = (name) => String(name).replace(/\s+(?:\(opc\)\s+)?(private limited|pvt\.?\s?ltd\.?|limited|llp)$/i, '').trim();
const SUBJECT_MAX = 90;
/** Whole words of `text`, at most `max` characters with the "…" that marks the cut; a joining word never comes last. */
function cutAtWord(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const whole = /\s/.test(cut) ? cut.replace(/\s+\S*$/, '') : cut;
  return `${whole.replace(/(?:\s+(?:and|for|of|&))+$/i, '')}…`;
}
/** The subject with the short name; when even that is too long, with the short name cut at a word. */
const subjectWith = (name, make) => {
  const short = shortName(name);
  return make(short).length <= SUBJECT_MAX ? make(short) : make(cutAtWord(short, SUBJECT_MAX - make('').length));
};

/** A company this new is congratulated. */
const RECENT_DAYS = 180;
const isRecent = (p) => Boolean(p.company.incorporated)
  && Date.parse(`${p.as_of}T00:00:00Z`) - Date.parse(`${p.company.incorporated}T00:00:00Z`) <= RECENT_DAYS * 86_400_000;

const EN = {
  greeting: (p) => `Hello ${p.company.name} team,`,
  intro(p, n) {
    const b = p.business;
    const offers = p.schemes.length > 1 ? 'Two government schemes' : 'One government scheme';
    const fresh = isRecent(p);
    const opening = fresh ? `Congratulations on starting ${n}. ` : '';
    if (!b?.text) return `${opening}${offers} may fit ${fresh ? 'it' : n}:`;
    const does = b.basis === 'website' ? `From its website, ${fresh ? 'it' : n} works in ${b.text.en}`
      : `${fresh ? 'It' : n} is registered for ${b.text.en}${b.focus ? `, and its name points to ${b.focus.en}` : ''}`;
    return `${opening}${does}. ${offers} may fit:`;
  },
  offer: (s) => `- ${s.title.en}: ${s.what.en}.${s.note ? ` ${s.note.en}` : ''}`,
  correct: 'If that is not your line of work, tell us and we will look again.',
  step: (p) => (p.first_step.shared ? `Both start with the same step: ${p.first_step.en}.` : `${p.schemes.length > 1 ? 'The first one' : 'It'} starts with ${p.first_step.en}.`),
  page: `The details, with the official source for each, are on your page:\n${PAGE_URL}`,
  ask: (p, n) => `Shall we check ${p.schemes.length > 1 ? 'both' : 'it'} for ${n}? Just reply "yes" and one of us will answer.`,
  why: (p) => (p.contact?.basis === 'published_by_company'
    ? `You are getting this email because ${p.company.name} publishes this address on its website, ${p.contact.domain}. If you would rather not hear from us, reply "unsubscribe" or use this link and we will not write again: ${UNSUBSCRIBE_URL}`
    : `You are getting this email because ${p.company.name}'s registered email address is published in the Ministry of Corporate Affairs register. If you would rather not hear from us, reply "unsubscribe" or use this link and we will not write again: ${UNSUBSCRIBE_URL}`),
  followIntro: (n, sentOn) => `A short follow-up to my email of ${formatDate(sentOn, 'en')} about government schemes for ${n}.`,
  followOffer: (p) => (p.schemes.length > 1 ? `One more may fit:\n${EN.offer(p.schemes.at(-1))}` : `This one may be the closest fit:\n${EN.offer(p.schemes[0])}`),
  followAsk: (n) => `Shall we check what fits ${n}? Just reply "yes" and one of us will answer. If not, you will not get another email from us about this.`,
  // a follow-up says why too, in fewer words than the first email
  followWhy: (p) => (p.contact?.basis === 'published_by_company'
    ? `You are getting this because ${p.company.name} publishes this address on its website, ${p.contact.domain}. To stop all emails from us: ${UNSUBSCRIBE_URL}`
    : `You are getting this because ${p.company.name}'s registered email address is in the Ministry of Corporate Affairs register. To stop all emails from us: ${UNSUBSCRIBE_URL}`),
  needIntro: (p, n) => `I wrote to you on ${formatDate(p.thread.first_sent_on, 'en')} about government schemes for ${n}. One more may fit:`,
};

const HI = {
  greeting: (p) => `नमस्ते ${p.company.name} टीम,`,
  intro(p, n) {
    const b = p.business;
    const offers = p.schemes.length > 1 ? 'दो सरकारी योजनाएँ आपके काम आ सकती हैं:' : 'एक सरकारी योजना आपके काम आ सकती है:';
    const fresh = isRecent(p);
    const opening = fresh ? `${n} की शुरुआत पर बधाई। ` : '';
    if (!b?.text) return `${opening}${offers}`;
    const its = fresh ? 'इसका' : `${n} का`;
    const does = b.basis === 'website' ? `वेबसाइट के अनुसार ${its} काम है: ${b.text.hi}`
      : `${its} पंजीकृत काम है: ${b.text.hi}${b.focus ? `, और नाम से यह ${b.focus.hi} से जुड़ा लगता है` : ''}`;
    return `${opening}${does}। ${offers}`;
  },
  offer: (s) => `- ${s.title.hi}: ${s.what.hi}।${s.note ? ` ${s.note.hi}` : ''}`,
  correct: 'अगर आपका काम कुछ और है, तो बताइए, हम फिर से देखेंगे।',
  step: (p) => (p.first_step.shared ? `दोनों का पहला कदम एक ही है: ${p.first_step.hi}।` : `${p.schemes.length > 1 ? 'पहली योजना' : 'इस योजना'} का पहला कदम है ${p.first_step.hi}।`),
  page: `पूरी जानकारी, हर योजना के सरकारी स्रोत के साथ, आपके पेज पर है:\n${PAGE_URL}`,
  ask: (p, n) => `क्या हम ${n} के लिए ${p.schemes.length > 1 ? 'दोनों योजनाएँ' : 'यह योजना'} जाँच लें? बस "हाँ" लिखकर जवाब दें; हमारी टीम का कोई व्यक्ति उत्तर देगा।`,
  why: (p) => (p.contact?.basis === 'published_by_company'
    ? `आपको यह ईमेल इसलिए मिला है क्योंकि ${p.company.name} ने यह पता अपनी वेबसाइट ${p.contact.domain} पर प्रकाशित किया है। अगर आप हमसे आगे कोई ईमेल नहीं चाहते, तो "unsubscribe" लिखकर जवाब दें या इस लिंक का उपयोग करें: ${UNSUBSCRIBE_URL}`
    : `आपको यह ईमेल इसलिए मिला है क्योंकि ${p.company.name} का पंजीकृत ईमेल पता कॉर्पोरेट कार्य मंत्रालय (MCA) के रजिस्टर में प्रकाशित है। अगर आप हमसे आगे कोई ईमेल नहीं चाहते, तो "unsubscribe" लिखकर जवाब दें या इस लिंक का उपयोग करें: ${UNSUBSCRIBE_URL}`),
  followIntro: (n, sentOn) => `${n} के लिए सरकारी योजनाओं पर ${formatDate(sentOn, 'hi')} के मेरे ईमेल के बाद एक छोटा-सा संदेश।`,
  followOffer: (p) => (p.schemes.length > 1 ? `एक और योजना आपके काम आ सकती है:\n${HI.offer(p.schemes.at(-1))}` : `यह योजना सबसे ज़्यादा काम आ सकती है:\n${HI.offer(p.schemes[0])}`),
  followAsk: (n) => `क्या हम जाँच लें कि ${n} के लिए क्या सही है? बस "हाँ" लिखकर जवाब दें; हमारी टीम का कोई व्यक्ति उत्तर देगा। अगर नहीं, तो इस बारे में हमारी ओर से आगे कोई ईमेल नहीं आएगा।`,
  followWhy: (p) => (p.contact?.basis === 'published_by_company'
    ? `आपको यह ईमेल इसलिए मिला है क्योंकि ${p.company.name} ने यह पता अपनी वेबसाइट ${p.contact.domain} पर प्रकाशित किया है। हमसे सभी ईमेल बंद करने के लिए: ${UNSUBSCRIBE_URL}`
    : `आपको यह ईमेल इसलिए मिला है क्योंकि ${p.company.name} का पंजीकृत ईमेल पता MCA के रजिस्टर में है। हमसे सभी ईमेल बंद करने के लिए: ${UNSUBSCRIBE_URL}`),
  needIntro: (p, n) => `मैंने ${formatDate(p.thread.first_sent_on, 'hi')} को ${n} के लिए सरकारी योजनाओं के बारे में लिखा था। एक और योजना काम आ सकती है:`,
};

const TEXT = { en: EN, hi: HI };

/**
 * The two blocks every email ends with, word for word: the signature and the paragraph saying why
 * the founder is getting it (where the address came from) with the opt-out. The AI is told to copy
 * them and QC checks that it did (qc.js, closing.*).
 */
export function closingBlocks(pack, { kind, language = 'en', sender, org }) {
  const t = TEXT[language];
  if (!t) throw new TypeError(`no templates for language ${language}`);
  return { signature: signature(sender, org), why: kind === 'follow_up' ? t.followWhy(pack) : t.why(pack) };
}

/**
 * A draft from the templates. `context`: { kind, language, sender: { name, title }, org: { name,
 * website }, firstSubject, firstSentOn } (the last two for a follow-up). Returns { subject, body }.
 * A first email names every scheme in the pack; a follow-up is about the last one, which the first
 * email did not name when there was another to add; a new-need message (kind 'new_need') is about its
 * one scheme, and names the date of the first email from pack.thread.
 */
export function templateDraft(pack, { kind, language = 'en', sender, org, firstSubject = null, firstSentOn = null }) {
  const t = TEXT[language];
  if (!t) throw new TypeError(`no templates for language ${language}`);
  const close = closingBlocks(pack, { kind, language, sender, org });
  const email = (subject, ...blocks) => ({ subject, body: [t.greeting(pack), ...blocks, close.signature, close.why].filter(Boolean).join('\n\n') });
  // the full registered name is in the greeting and the last paragraph; in between, the name people use
  const n = shortName(pack.company.name);
  if (kind === 'follow_up') {
    if (!firstSubject || !firstSentOn) throw new TypeError('a follow-up needs the first email\'s subject and date');
    return email(cutAtWord(`Re: ${firstSubject}`, SUBJECT_MAX), `${t.followIntro(n, firstSentOn)} ${t.followOffer(pack)}`, t.page, t.followAsk(n));
  }
  const subject = subjectWith(pack.company.name, (name) => `${name}: ${pack.schemes[0].subject[language]}`);
  const step = pack.first_step ? t.step(pack) : '';
  if (kind === 'first_touch') {
    const service = [pack.service.main, pack.service.extra].filter(Boolean).map((s) => s[language]).join(' ');
    return email(subject, [t.intro(pack, n), ...pack.schemes.map(t.offer)].join('\n'),
      [step, pack.business?.confidence === 'doubtful' ? t.correct : ''].filter(Boolean).join(' '), service, t.page, t.ask(pack, n));
  }
  if (kind === 'new_need') {
    if (!pack.need || !pack.thread?.first_sent_on) throw new TypeError('a new-need message needs pack.need and the first email\'s date');
    return email(subject, `${t.needIntro(pack, n)}\n${t.offer(pack.schemes[0])}`, step, pack.service.main[language], t.page, t.ask(pack, n));
  }
  throw new TypeError(`no template for ${kind}`);
}
