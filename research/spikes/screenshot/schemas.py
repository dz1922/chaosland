NUM = {"type": ["number", "null"]}
STR = {"type": ["string", "null"]}
SUMMARY_FIELDS = ["total_assets", "market_value", "unrealized_pl", "today_pl", "today_pl_pct", "buying_power", "available_cash", "withdrawable_cash"]
POS_FIELDS = ["market_value", "qty", "available", "cost", "price", "pl", "pl_pct", "weight_pct"]

A_SCHEMA = {
  "type": "object", "additionalProperties": False,
  "required": ["account", "summary", "positions"],
  "properties": {
    "account": {"type": "object", "additionalProperties": False,
      "required": ["broker_name", "account_masked", "currency", "market"],
      "properties": {"broker_name": STR, "account_masked": STR,
        "currency": {"type": "string", "enum": ["HKD", "CNY", "USD", "unknown"]},
        "market": {"type": "string", "enum": ["HK", "CN_A", "US", "mixed", "unknown"]}}},
    "summary": {"type": "object", "additionalProperties": False, "required": SUMMARY_FIELDS,
      "properties": {k: NUM for k in SUMMARY_FIELDS}},
    "positions": {"type": "array", "items": {"type": "object", "additionalProperties": False,
      "required": ["name"] + POS_FIELDS,
      "properties": {"name": {"type": "string"}, **{k: NUM for k in POS_FIELDS}}}}}}

A_PROMPT = """This is a screenshot of a brokerage app's holdings page. Extract the account and every position into the schema.
Rules:
- Use only values printed on screen. If a value is not shown, or shown as '-', use null. Never compute or infer a number.
- Numbers as plain JSON numbers (no thousands separators). Percentages as the number shown (e.g. 12.34 for 12.34%).
- broker_name and account_masked: exactly as printed, or null if not printed. Do not guess the broker from app styling.
- Field meanings: total_assets 总资产/X币资产; market_value 市值; unrealized_pl 持仓盈亏/浮动盈亏; today_pl 今日/当日盈亏 (amount); today_pl_pct its percent; buying_power 购买力; available_cash 可用; withdrawable_cash 可取.
- Positions: name as printed; market_value 市值; qty 持仓; available 可用; cost 成本; price 现价; pl 盈亏 amount; pl_pct 盈亏%; weight_pct 持仓占比.
- Cells often stack two values (e.g. 持仓/可用 means qty on top, available below)."""

B_SUM_ENUM = SUMMARY_FIELDS + ["other"]
B_POS_ENUM = POS_FIELDS + ["other"]
B_SCHEMA = {
  "type": "object", "additionalProperties": False,
  "required": ["account", "summary", "positions"],
  "properties": {
    "account": {"type": "object", "additionalProperties": False,
      "required": ["broker_text", "account_text", "account_type_text", "currency_text"],
      "properties": {"broker_text": STR, "account_text": STR, "account_type_text": STR, "currency_text": STR}},
    "summary": {"type": "array", "items": {"type": "object", "additionalProperties": False,
      "required": ["label_shown", "field", "raw"],
      "properties": {"label_shown": {"type": "string"}, "field": {"type": "string", "enum": B_SUM_ENUM}, "raw": {"type": "string"}}}},
    "positions": {"type": "array", "items": {"type": "object", "additionalProperties": False,
      "required": ["name_raw", "values"],
      "properties": {"name_raw": {"type": "string"},
        "values": {"type": "array", "items": {"type": "object", "additionalProperties": False,
          "required": ["label_shown", "field", "raw"],
          "properties": {"label_shown": {"type": "string"}, "field": {"type": "string", "enum": B_POS_ENUM}, "raw": {"type": "string"}}}}}}}}}

B_PROMPT = """This is a screenshot of a brokerage app's holdings page. Transcribe it. Do NOT interpret or convert numbers.
- raw: the characters exactly as displayed, including thousands separators, +/- signs, % signs, and '-' for an empty cell.
- account: broker_text and account_text (e.g. a masked number) exactly as printed in the header, null if absent. account_type_text: any label naming the account/currency/market (e.g. '人民币账户A股', '港币资产'). currency_text: any currency word shown. Do not guess from app styling.
- summary: one entry per labelled figure in the account summary area. label_shown is the label verbatim. field maps it: total_assets 总资产/X币资产; market_value 市值; unrealized_pl 持仓盈亏/浮动盈亏; today_pl 今日/当日盈亏 amount; today_pl_pct its percent; buying_power 购买力; available_cash 可用; withdrawable_cash 可取; else other.
- positions: one entry per holding row, top to bottom. name_raw verbatim. values: one entry per displayed figure in the row, including '-' cells. Column headers like '持仓/可用' or '成本/现价' mean the top line is the first, the bottom line the second; label_shown is that single label (e.g. '可用'). field: market_value 市值; qty 持仓; available 可用; cost 成本; price 现价; pl 盈亏 amount; pl_pct 盈亏 percent; weight_pct 持仓占比; else other."""

import copy as _c
B2_SCHEMA = _c.deepcopy(B_SCHEMA)
_pos = B2_SCHEMA["properties"]["positions"]["items"]
_pos["required"].append("name_legible"); _pos["properties"]["name_legible"] = {"type": "boolean"}
_val = _pos["properties"]["values"]["items"]; _val["required"].append("legible"); _val["properties"]["legible"] = {"type": "boolean"}
_sum = B2_SCHEMA["properties"]["summary"]["items"]; _sum["required"].append("legible"); _sum["properties"]["legible"] = {"type": "boolean"}
_acc = B2_SCHEMA["properties"]["account"]; _acc["required"].append("account_text_legible"); _acc["properties"]["account_text_legible"] = {"type": "boolean"}
B2_PROMPT = B_PROMPT + """
- Legibility: set legible (or name_legible / account_text_legible) to false whenever you are not certain of EVERY character, and write '?' in place of each character you cannot read. A wrong value marked legible is the worst outcome; marking a readable value illegible only costs the user one glance. Never substitute a plausible name or number for one you cannot read."""
