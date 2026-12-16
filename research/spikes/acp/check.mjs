// Throwaway: verify every number in the final answer traces to stub data.
import { readFileSync } from "node:fs";
const s = JSON.parse(readFileSync(process.argv[2], "utf8"));
const allowed = new Set();
const add = (x) => { allowed.add(+(+x).toFixed(2)); allowed.add(+Math.abs(+x).toFixed(2)); };
// stub data, including tickers' fields and dates
for (const n of [120,230.5,27660,200,145.2,29040,50,440,22000, 28200,-540,-1.91,27800,1240,4.46,21800,200,0.92, 77800,78700,900,1.16, 2026,12,14,15]) add(n);
// derived values an answer may legitimately state: weights of total
for (const mv of [27660,29040,22000]) { add((mv/78700*100).toFixed(1)); add((mv/78700*100).toFixed(2)); add(Math.round(mv/78700*100)); }
const text = s.text ?? "";
const nums = [...text.replace(/(\d),(\d{3})/g, "$1$2").replace(/(\d)-(\d)/g, "$1 $2").matchAll(/(?<![\d.])-?\d+(?:\.\d+)?/g)].map((m) => +m[0]);
const unknown = nums.filter((n) => !allowed.has(+n.toFixed(2)));
const norm = text.replace(/(\d),(\d{3})/g, "$1$2");
const res = {
  file: process.argv[2],
  largestIsNVDA: /NVDA|英伟达/.test(text) && norm.includes("29040"),
  dailyChangeStated: norm.includes("1240") || norm.includes("900"),
  numbersFound: nums.length, unknownNumbers: unknown,
};
res.pass = res.largestIsNVDA && res.dailyChangeStated && unknown.length === 0;
console.log(JSON.stringify(res));
