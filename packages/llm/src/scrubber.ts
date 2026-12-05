import { ValidationError } from "@seller-pulse/core";

export class ScrubBlockedError extends ValidationError {
  readonly reason: string;

  constructor(reason: string) {
    super(`LLM input blocked by PII scrubber: ${reason}`);
    this.reason = reason;
  }
}

export interface ScrubResult {
  blocked: boolean;
  reason?: "resident_registration_number";
  scrubbedText: string;
  replacements: {
    phones: number;
    emails: number;
    addresses: number;
  };
}

// Resident registration number: YYMMDD-[1-8]XXXXXX or explicit 6-7 digits with hyphen.
const RRN_STRICT_REGEX =
  /(?<![0-9])\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])[- ]?[1-8]\d{6}(?![0-9])/;
const RRN_HYPHEN_REGEX = /(?<![0-9])\d{6}-\d{7}(?![0-9])/;

const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const MOBILE_REGEX = /(?<![0-9])01[016789][-.\s]?\d{3,4}[-.\s]?\d{4}(?![0-9])/g;
const LANDLINE_REGEX = /(?<![0-9])(?:02|0[3-6][1-5]|070|050\d)[-.\s]?\d{3,4}[-.\s]?\d{4}(?![0-9])/g;

// Matches Korean administrative + street/dong + building number, or explicit apartment dong/ho.
const ADDRESS_WITH_ADMIN_PREFIX_REGEX =
  /(?:[가-힣]{1,10}(?:특별시|광역시|특별자치시|특별자치도|도|시|군|구)\s+){1,3}[가-힣0-9]{1,15}(?:읍|면|동|가|로|길)\s*\d+(?:-\d+)?(?:\s*(?:번지|번길))?(?:\s+\d{1,4}동)?(?:\s+\d{1,4}호)?(?:\s+\d{1,3}층)?/g;
const ROAD_GIL_ADDRESS_REGEX =
  /(?<![가-힣])[가-힣0-9]{2,12}(?:로|길)\s*\d+(?:-\d+)?(?:\s+\d{1,4}동)?(?:\s+\d{1,4}호)?(?:\s+\d{1,3}층)?(?![a-zA-Z0-9])/g;
const APT_DONG_HO_REGEX = /(?<![0-9])\d{1,4}동\s*\d{1,4}호(?![0-9])/g;

const NON_ADDRESS_ROAD_WORDS = new Set(["가로", "세로", "키로", "따로", "바로", "서로", "주로"]);

/**
 * Scrubs buyer PII before sending text to Vertex AI Gemini (SPEC.md section 8.4).
 * Keeps order numbers; replaces phones/emails/addresses; blocks resident registration numbers.
 */
export function scrubText(input: string): ScrubResult {
  if (RRN_STRICT_REGEX.test(input) || RRN_HYPHEN_REGEX.test(input)) {
    return {
      blocked: true,
      reason: "resident_registration_number",
      scrubbedText: "",
      replacements: { phones: 0, emails: 0, addresses: 0 },
    };
  }

  let phones = 0;
  let emails = 0;
  let addresses = 0;

  let text = input.replace(EMAIL_REGEX, () => {
    emails += 1;
    return "[이메일]";
  });

  text = text.replace(MOBILE_REGEX, () => {
    phones += 1;
    return "[전화번호]";
  });

  text = text.replace(LANDLINE_REGEX, () => {
    phones += 1;
    return "[전화번호]";
  });

  text = text.replace(ADDRESS_WITH_ADMIN_PREFIX_REGEX, () => {
    addresses += 1;
    return "[주소]";
  });

  text = text.replace(ROAD_GIL_ADDRESS_REGEX, (match) => {
    const stem =
      match
        .trim()
        .split(/\s+/)[0]
        ?.replace(/\d+(?:-\d+)?$/, "") ?? "";
    const prefixWord = stem.replace(/(?:로|길)$/, "");
    // Avoid scrubbing product dimensions like "가로 30" or "세로 20".
    if (NON_ADDRESS_ROAD_WORDS.has(stem) || NON_ADDRESS_ROAD_WORDS.has(prefixWord)) {
      return match;
    }
    addresses += 1;
    return "[주소]";
  });

  text = text.replace(APT_DONG_HO_REGEX, () => {
    addresses += 1;
    return "[주소]";
  });

  return {
    blocked: false,
    scrubbedText: text,
    replacements: { phones, emails, addresses },
  };
}

export function scrubForLlm(input: string): string {
  const result = scrubText(input);
  if (result.blocked) {
    throw new ScrubBlockedError(result.reason ?? "blocked");
  }
  return result.scrubbedText;
}
