/**
 * §8-I guard for model-written prose (judgment reasons): numbers belong to tool facts, never to free text.
 *
 * The V8 verifier only scans Arabic digits, so a reason such as 「过去十年亏损」 or 「利润率百分之九十九」 would slip past
 * it as an unprovenanced number. This detector rejects Arabic / full-width digits AND Chinese-numeral quantities, while
 * leaving ordinary words that merely contain numeral characters (一般、唯一、统一、千万不要、十分、万一) alone.
 */

const CN_DIGIT = "零〇一二三四五六七八九两";
const CN_ALL = `${CN_DIGIT}十百千万亿`;

const NUMERIC_PROSE_PATTERNS: readonly RegExp[] = [
  // Arabic and full-width digits.
  /[0-9０-９]/,
  // 百分之九十九 / 千分之五 / 万分之三
  new RegExp(`(?:百分之|千分之|万分之)[${CN_ALL}]`),
  // Composite numerals: 九十 / 三千 / 两万 / 五亿 / 十五 / 二十三
  new RegExp(`[${CN_DIGIT}](?:[十百千万亿])`),
  new RegExp(`十[${CN_DIGIT}]`),
  // A numeral followed by a quantity unit: 十年 / 三倍 / 两成 / 五个百分点 / 三个季度 / 八亿 / 五元 / 两万股
  new RegExp(
    `[${CN_ALL}](?:个百分点|个点|%|％|‰|倍|成(?!本|长|为|功|熟|员|立|果|交|分|绩|效|就|型|品|不变)|年(?!代|轻|度|报|内|初|底|末|会|化|龄|级|鉴|金|货|终)|个?季度|个月|周年|亿|元|美元|港元|块钱|股(?![价市权息东票本]))`,
  ),
];

/** Returns the first numeric fragment found in `text`, or `null` when the prose is number free. */
export function findNumericProse(text: string): string | null {
  for (const re of NUMERIC_PROSE_PATTERNS) {
    const match = re.exec(text);
    if (match) return match[0];
  }
  return null;
}
