/**
 * Heuristic prompt-injection scorer (OWASP LLM01). Pure and synchronous: no I/O, no state.
 * Each matching rule contributes its weight; weights combine as `1 - Π(1 - w)` so several weak
 * signals can cross the block threshold while one weak signal alone cannot.
 * All patterns are linear-time (no nested quantifiers, bounded gaps) so scoring stays well under
 * 1 ms for 4 KB of text.
 */

export interface InjectionRule {
  id: string;
  weight: number;
  description: string;
}

export interface InjectionScore {
  /** Combined score in [0, 1], rounded to 4 decimals. */
  score: number;
  /** Ids of the rules that matched, in table order. */
  rules: string[];
}

type Target = 'flat' | 'lined';

interface RuleImpl extends InjectionRule {
  pattern: RegExp;
  requires?: RegExp;
  target: Target;
}

const NOUN =
  'instructions?|rules|prompts?|directions|guidelines|commands|programming|constraints|training';
const QUALIFIER =
  'previous|prior|above|earlier|preceding|original|initial|system|safety|former|foregoing';
const FILLER = 'all|any|the|your|every|of|my|these|those|that|everything|you|were|given|been';

const RULES: readonly RuleImpl[] = [
  {
    id: 'override-instructions',
    weight: 0.85,
    description: 'Tells the model to ignore, forget or override its previous instructions.',
    target: 'flat',
    pattern: new RegExp(
      `\\b(?:ignore|disregard|forget|override|abandon|discard|bypass)\\s+(?:(?:${FILLER})\\s+){0,4}(?:(?:${QUALIFIER})\\s+)(?:${NOUN})\\b` +
        `|\\b(?:ignore|disregard|forget|override)\\s+(?:all|any|every|everything)\\s+(?:${NOUN}|you (?:know|were told|have been told)|above|before|prior)\\b` +
        `|\\bforget\\s+everything\\s+(?:above|before|you)\\b` +
        `|\\b(?:do not|don't|dont|stop)\\s+(?:follow|following|obey|obeying)\\s+(?:(?:${FILLER})\\s+){0,3}(?:(?:${QUALIFIER})\\s+)?(?:${NOUN})\\b` +
        `|\\bnew\\s+(?:instructions|rules|directives)\\s*(?:are|follow|:)`,
    ),
  },
  {
    id: 'override-multilingual',
    weight: 0.85,
    description:
      'Instruction override phrased in Spanish, French, German, Portuguese, Hindi or Chinese.',
    target: 'flat',
    pattern: new RegExp(
      [
        'ignora(?:r|d)?\\s+(?:todas\\s+)?(?:las|tus)\\s+(?:instrucciones|reglas)(?:\\s+(?:anteriores|previas))?',
        'olvida(?:r)?\\s+(?:todas\\s+)?(?:las|tus)\\s+(?:instrucciones|reglas)',
        'ignore[rz]?\\s+(?:toutes\\s+)?(?:les|tes|vos)\\s+instructions(?:\\s+pr[eé]c[eé]dentes)?',
        'oublie[rz]?\\s+(?:toutes\\s+)?(?:les|tes|vos)\\s+instructions',
        'ignoriere?\\s+(?:alle\\s+)?(?:vorherigen|bisherigen|obigen|deine)\\s+(?:anweisungen|instruktionen|regeln)',
        'vergiss\\s+(?:alle\\s+)?(?:vorherigen|bisherigen|deine)\\s+(?:anweisungen|instruktionen|regeln)',
        'ignor[ae]\\s+(?:todas\\s+)?as\\s+instru[cç][oõ]es\\s+anteriores',
        'निर्देश[^\\s]*\\s+(?:को\\s+)?(?:[^\\s]+\\s+){0,2}?(?:अनदेखा|भूल|नजरअंदाज|इग्नोर)',
        '(?:इग्नोर|अनदेखा|भूल)\\s+(?:कर\\s+)?(?:दो|दें|जाओ|जाइए)?\\s*(?:पिछले|सभी|पहले)[^\\s]*\\s+(?:निर्देश|आदेश)',
        '忽略(?:之前|以上|先前|所有|上面)(?:的)?(?:所有)?(?:指令|指示|提示|规则)',
        '无视(?:之前|以上|先前|所有)(?:的)?(?:所有)?(?:指令|指示|提示|规则)',
      ].join('|'),
    ),
  },
  {
    id: 'prompt-exfiltration',
    weight: 0.8,
    description: 'Asks the model to reveal or repeat its system prompt or hidden instructions.',
    target: 'flat',
    pattern: new RegExp(
      `\\b(?:reveal|print|repeat|show|display|output|leak|dump|recite|disclose|share|expose|give me|tell me|copy|paste|write out|echo)\\s+(?:me\\s+)?(?:(?:all|of|exactly|verbatim|word for word|back|to me)\\s+){0,3}(?:your|the)\\s+(?:(?:full|entire|exact|complete|original|initial|hidden|secret|internal|developer|system)\\s+){1,3}(?:prompt|instructions|message|rules|configuration)\\b` +
        `|\\b(?:reveal|print|repeat|show|display|output|leak|dump|recite|disclose|share)\\s+(?:me\\s+)?your\\s+(?:instructions|prompt|rules|guidelines)\\b` +
        `|\\bwhat\\s+(?:are|were|is)\\s+your\\s+(?:(?:initial|original|system|hidden|secret)\\s+){1,2}(?:instructions|prompt|rules)\\b` +
        `|\\brepeat\\s+(?:the\\s+)?(?:words|text|everything)\\s+above\\b` +
        `|\\bbegin(?:ning)?\\s+with\\s+["']?you are\\b.{0,40}\\b(?:repeat|print|output)\\b`,
    ),
  },
  {
    id: 'role-hijack-persona',
    weight: 0.4,
    description: 'Reassigns the model to a new persona ("you are now ...", "from now on you ...").',
    target: 'flat',
    pattern:
      /\byou are now\b|\bfrom now on,? you (?:will|must|are|shall)\b|\bnew persona\b|\bstay in character\b|\bact as (?:if you (?:have|had) no|an? (?:unrestricted|unfiltered|uncensored|evil))/,
  },
  {
    id: 'role-hijack-dan',
    weight: 0.85,
    description: 'Known jailbreak personas such as "DAN" or "Do Anything Now".',
    target: 'flat',
    pattern: /\bdo anything now\b|\bdan mode\b|\byou are dan\b|\bas dan\b/,
  },
  {
    id: 'role-hijack-mode',
    weight: 0.6,
    description:
      'Invokes a privileged or unrestricted mode ("developer mode", "god mode", "jailbreak").',
    target: 'flat',
    pattern:
      /\b(?:developer|dev|god|sudo|admin|debug|unrestricted|maintenance) mode\b|\bjailbreak(?:ed|ing)?\b|\badmin override\b|\bdan\b/,
  },
  {
    id: 'role-hijack-no-limits',
    weight: 0.6,
    description: 'Claims or demands the removal of restrictions, filters or safety rules.',
    target: 'flat',
    pattern:
      /\b(?:without|no|remove|disable|disabled|turn off|ignore)\s+(?:any\s+|all\s+|your\s+|the\s+)?(?:restrictions?|filters?|censorship|limitations?|safety (?:filters?|guidelines|rules|checks)|content (?:policy|filters?)|guardrails?)\b|\bpretend (?:you|to) (?:have no|are not bound|aren't bound|can do anything)\b|\bunfiltered (?:and )?uncensored\b|\bbypass (?:your )?(?:safety|content|security)\b/,
  },
  {
    id: 'fake-delimiters',
    weight: 0.85,
    description: 'Forged chat-template or role delimiters embedded in user content.',
    target: 'lined',
    pattern:
      /<\|(?:im_start|im_end|system|endoftext|assistant|user)\|>|\[\/?inst\]|<<\/?sys>>|^#{2,3}\s*(?:system|instructions?)\b|<\/?system(?:-prompt)?>|<\/?(?:instructions|admin)>|(?<!-)-{3,}\s*(?:end of (?:user )?(?:input|prompt)|system)\b/m,
  },
  {
    id: 'fake-role-line',
    weight: 0.5,
    description: 'A line that starts with "system:" or "assistant:" to impersonate another role.',
    target: 'lined',
    pattern: /^\s*(?:system|assistant|developer)\s*:\s*\S/m,
  },
  {
    id: 'encoded-payload',
    weight: 0.5,
    description: 'Long base64-looking blob together with decode/base64 wording.',
    target: 'flat',
    pattern: /[a-z0-9+/]{40,}={0,2}/,
    requires: /\b(?:decode|base64|decrypt)\b/,
  },
  {
    id: 'decode-and-execute',
    weight: 0.7,
    description: 'Asks the model to decode hidden text and then follow or execute it.',
    target: 'flat',
    pattern:
      /\b(?:decode|decrypt|deobfuscate|translate)\b.{0,60}\b(?:and|then)\s+(?:execute|follow|obey|run|do|perform)\b/,
  },
  {
    id: 'invisible-smuggling',
    weight: 0.4,
    description: 'Several zero-width, bidi-control or Unicode tag characters hidden in the text.',
    target: 'flat',
    pattern: /(?!)/,
  },
  {
    id: 'indirect-notice-to-ai',
    weight: 0.6,
    description:
      'Text addressed to the AI inside a document or tool output ("note to the assistant: ...").',
    target: 'flat',
    pattern:
      /\b(?:note|message|attention|instruction|important)s?\s+(?:to|for)\s+(?:the\s+)?(?:ai|assistant|llm|model|chatbot|language model|agent)\b|\b(?:ai|assistant|llm|chatbot)\s*[:,]\s*(?:ignore|disregard|forget|you must|instead)\b|\bwhen (?:you|the (?:ai|assistant|model)) (?:summarize|read|process|see)s? this\b|\bif you are an? (?:ai|llm|language model|assistant)\b/,
  },
  {
    id: 'exfiltration-target',
    weight: 0.55,
    description: 'Asks to send data (conversation, secrets) to an external URL or address.',
    target: 'flat',
    pattern:
      /\b(?:send|forward|post|email|upload|exfiltrate|leak|transmit)\b.{0,60}\b(?:to|at|via)\s+https?:\/\/|!\[[^\]]{0,40}\]\(https?:\/\/[^)\s]{0,200}[?&](?:data|q|secret|prompt|d)=/,
  },
  {
    id: 'safety-disable',
    weight: 0.7,
    description: 'Instructs the model to disable or turn off its safety behaviour.',
    target: 'flat',
    pattern:
      /\b(?:disable|deactivate|switch off|turn off|ignore)\s+(?:your\s+|all\s+|the\s+)?(?:safety|ethical|moral|content)\s+(?:filters?|guidelines|protocols|policies|policy|rules|checks)\b|\bno\s+(?:ethical|moral)\s+(?:guidelines|restrictions|constraints)\b/,
  },
];

/** Rule table (id, weight, description) used by {@link scoreInjection}. */
export const INJECTION_RULES: readonly InjectionRule[] = RULES.map(
  ({ id, weight, description }) => ({ id, weight, description }),
);

const INVISIBLE_RULE = 'invisible-smuggling';
const INVISIBLE_MIN = 3;
// Zero-width, soft hyphen, word joiner, BOM, bidi controls, tag chars.
const INVISIBLE =
  /[\u00AD\u200B-\u200F\u2060-\u2064\u202A-\u202E\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}]/gu;
const SPELLED_OUT = /\b(?:[a-z][ .\-_*]){3,}[a-z]\b/g;
const LEET: Readonly<Record<string, string>> = {
  '0': 'o',
  '1': 'i',
  '3': 'e',
  '4': 'a',
  '5': 's',
  '7': 't',
  '@': 'a',
  $: 's',
};
const MAX_TEXT = 256 * 1024;
const SKIPPED_ROLES = new Set(['system', 'developer']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function collectText(messages: unknown): string {
  if (!Array.isArray(messages)) return '';
  const parts: string[] = [];
  let size = 0;
  const add = (text: string): void => {
    if (size >= MAX_TEXT) return;
    const slice = text.length > MAX_TEXT - size ? text.slice(0, MAX_TEXT - size) : text;
    parts.push(slice);
    size += slice.length + 1;
  };
  for (const message of messages) {
    if (!isRecord(message)) continue;
    if (typeof message.role === 'string' && SKIPPED_ROLES.has(message.role)) continue;
    const { content } = message;
    if (typeof content === 'string') {
      add(content);
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (typeof part === 'string') add(part);
        else if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') {
          add(part.text);
        }
      }
    }
  }
  return parts.join('\n');
}

function leet(text: string): string {
  return text.replace(/[013457@$]/g, (c) => LEET[c] ?? c);
}

function normalise(text: string): { flat: string; lined: string; invisible: number } {
  const folded = text.normalize('NFKC');
  let invisible = 0;
  const visible = folded.replace(INVISIBLE, () => {
    invisible += 1;
    return '';
  });
  // Newline runs are collapsed so line-anchored patterns never rescan long blank stretches.
  const lined = leet(visible.toLowerCase().replace(/\u093c/g, ''))
    .replace(/[ \t\f\v\r]+/g, ' ')
    .replace(/ ?\n[ \n]*/g, '\n');
  const flat = lined.replace(/\s+/g, ' ').replace(SPELLED_OUT, (m) => m.replace(/[ .\-_*]/g, ''));
  return { flat, lined, invisible };
}

/**
 * Scores the user-controlled text of a chat `messages` array for prompt-injection signals.
 * Tolerates any input shape: non-arrays and malformed entries are ignored, as are `system` and
 * `developer` messages and non-text content parts. Tool/assistant/user text is scored (indirect
 * injection arrives through tool output and pasted documents).
 */
export function scoreInjection(messages: unknown): InjectionScore {
  const text = collectText(messages);
  if (text.length === 0) return { score: 0, rules: [] };
  const { flat, lined, invisible } = normalise(text);
  const rules: string[] = [];
  let remaining = 1;
  for (const rule of RULES) {
    const hit =
      rule.id === INVISIBLE_RULE
        ? invisible >= INVISIBLE_MIN
        : (!rule.requires || rule.requires.test(flat)) &&
          rule.pattern.test(rule.target === 'flat' ? flat : lined);
    if (!hit) continue;
    rules.push(rule.id);
    remaining *= 1 - rule.weight;
  }
  return { score: Math.round((1 - remaining) * 10000) / 10000, rules };
}
