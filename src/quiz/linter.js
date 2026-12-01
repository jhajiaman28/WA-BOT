const BANNED_WORDS = ['ego', 'अहंकार', 'विद्या', 'अविद्या'];
const REFLECTIVE_EMOJIS = ['🪞', '🕯️', '🎭'];

function stripPostId(text) {
  return (text || '')
    .replace(/\[?P-\d+\]?\s*[-|:]?\s*/gi, '')
    .trim();
}

function extractDistinctiveTokens(text = '') {
  const nums = (text.match(/\b\d{2,4}\b/g) || []).filter((n) => !['2026', '2025'].includes(n));
  const latin = (text.match(/\b[A-Za-z]{5,}\b/g) || []).map((w) => w.toLowerCase());
  return { nums: new Set(nums), latin: new Set(latin) };
}

function lintPostPackage(post) {
  const errors = [];
  const warnings = [];
  const combined = [post.Morning_Context, post.Question, post.Evening_Answer].join('\n');

  for (const word of BANNED_WORDS) {
    if (combined.toLowerCase().includes(word.toLowerCase())) {
      errors.push(`Banned term found: "${word}"`);
    }
  }

  if (/[अ-ह]+.*\([A-Za-z\s]+\)/.test(combined)) {
    errors.push('Possible dual-bracket translation detected.');
  }

  if (/—[*_]|[*_]—/.test(combined)) {
    errors.push('Missing space between em-dash and WhatsApp markdown marker (* or _).');
  }

  let options = [];
  try {
    options = JSON.parse(post.Options_JSON || '[]');
  } catch {
    errors.push('Options_JSON is not valid JSON.');
  }

  if (!Array.isArray(options) || options.length < 4 || options.length > 5) {
    errors.push('Must contain 4 or 5 standalone options.');
  } else {
    const metaRegex = /(both\s+[a-e]\s+and\s+[a-e]|all of the above|none of the above|दोनों सही|उपरोक्त सभी|^\s*1\s*,\s*2\s*,\s*3\s*,\s*4\s*$)/i;
    for (const opt of options) {
      if (metaRegex.test(opt)) {
        errors.push(`Meta/combo option not allowed: "${opt}"`);
      }
    }

    // Anti-40/44 Check 1: Balanced option lengths
    const lengths = options.map((o) => String(o || '').trim().length).filter((n) => n > 0);
    if (lengths.length >= 4) {
      const minL = Math.min(...lengths);
      const maxL = Math.max(...lengths);
      if (minL > 0 && maxL / minL > 2.2) {
        warnings.push(`Option length imbalance (${minL} vs ${maxL} chars) — may visually give away the answer.`);
      }
    }

    // Anti-40/44 Check 2: Exclusive reflective emoji giveaway
    const emojiHits = options.filter((o) => REFLECTIVE_EMOJIS.some((e) => String(o).includes(e)));
    if (emojiHits.length === 1) {
      warnings.push('Reflective emoji (🪞/🕯️/🎭) appears on only 1 option — remove or balance emojis.');
    }

    // Anti-40/44 Check 3: Context-to-option exclusive number/keyword leak
    const ctxTokens = extractDistinctiveTokens(post.Morning_Context || '');
    for (const num of ctxTokens.nums) {
      const matched = options.filter((o) => new RegExp(`\\b${num}\\b`).test(String(o)));
      if (matched.length === 1) {
        warnings.push(`Context number "${num}" appears in only 1 option — potential keyword leak.`);
      }
    }
  }

  if (!post.Morning_Poster_Ref || !post.Evening_Poster_Ref) {
    errors.push('Missing Morning or Evening Poster reference.');
  }

  return { valid: errors.length === 0, errors, warnings };
}

function renderPreview(post) {
  let options = [];
  try {
    options = JSON.parse(post.Options_JSON || '[]');
  } catch {
    options = [];
  }

  const check = lintPostPackage(post);
  const warnBlock = check.warnings.length
    ? `\n⚠️ *Anti-Guessability Warnings:*\n${check.warnings.map((w) => `• ${w}`).join('\n')}`
    : '';

  const morningBlock = [
    `*QUIZ — Day ${post.Day_X || '?'} | ${post.Scheduled_Date || 'TBD'}*`,
    '───────────────────',
    stripPostId(post.Morning_Context),
    '',
    `❓ *Question:* ${stripPostId(post.Question)}`,
    ...options.map((o, i) => `${i + 1}. ${o}`),
    `🖼 Morning Poster: ${post.Morning_Poster_Ref || 'MISSING'}`,
    warnBlock,
  ].filter(Boolean).join('\n');

  const eveningBlock = [
    `*[Answer - QUIZ - Day ${post.Day_X || '?'} | ${post.Scheduled_Date || 'TBD'}]*`,
    `✅ *Correct:* ${post.Correct_Option || '?'}`,
    stripPostId(post.Evening_Answer),
    `🖼 Evening Poster: ${post.Evening_Poster_Ref || 'MISSING'}`,
  ].join('\n');

  return `${morningBlock}\n\n---\n\n${eveningBlock}`;
}

module.exports = { stripPostId, lintPostPackage, renderPreview };

