// Apply only to explicitly selected business fields. Never flatten whole notes or
// reports into a brief. Credential detection remains the final export gate.
const sql = /\b(?:select\b.+\bfrom|insert\s+into|delete\s+from|update\b.+\bset|(?:truncate|alter|drop|create)\s+table|SQL)\b/i;
const operational = [
  sql,
  /清理(?:提示|风险|脚本|账本|冲突|依赖|命令|例外|SQL)|(?:禁止|执行|数据库|数据|内部)清理|待核销|未核销|未决写入|归属不明|手工清除/i,
  /\b(?:cleanup|selftest|step-log|case-results|charter-review|delivery-R\d+|dbhub|optimization-observations|strict-v\d+)\b|\.sql\b/i,
  /(?:审阅|审核|签收|审批)(?:人|者|记录|身份|意见|备注)|人工(?:备注|说明|更正)|内部(?:备注|说明|记录|专用)|(?:reviewer|reviewed by)\b/i,
  /工具(?:诊断|观察)|诊断信息|(?:需求点|场景)覆盖|独立断言进度|证据核查|补采并绑定|源码排查|核证失败|详细计时|执行时间与步数|耗时构成/,
  /file:\/\/|https?:\/\/|\/(?:Users|home|tmp|private|var|opt)\/|[a-z]:\\|\b(?:src|ui|tests|frontend|backend|evidence)\/|\.(?:ts|tsx|vue|java|py|go|js|jsx|kt|jsonl?|har|log|toml|yaml)\b/i,
];

export function businessText(raw = ""): string {
  const plain = raw
    .replace(/<!--[\s\S]*?-->|~~~[\s\S]*?~~~|```[\s\S]*?```/g, "")
    .replace(/!?\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\*\*|`/g, "");
  // Multi-line SQL can leave column names and predicates on unrelated lines.
  if (/[\r\n]/.test(plain) && sql.test(plain.replace(/\s+/g, " "))) return "";
  return plain
    .split(/\r?\n|(?<=[。！？；;])/)
    .map(line => line.trim())
    .filter(line => line && !operational.some(pattern => pattern.test(line)))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}
