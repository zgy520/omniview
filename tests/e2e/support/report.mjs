import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Stable keys use the task heading and local ordinal, never the global Markdown line.
// A check can contain both a verifiable assertion and a hardware or visual requirement.
export async function checklist(root) {
  const source = await readFile(join(root, 'docs/manual-qa.md'), 'utf8');
  const checks = [];
  const count = new Map();
  let group, anchor;
  for (const [index, line] of source.split(/\r?\n/).entries()) {
    if (/^#{2,3} /.test(line)) {
      // A section without a task number goes by the anchor right above its heading.
      group = line.split(' · ')[0].match(/[A-Z][A-Z0-9]*-\d+[ab]?/g)?.join('+') ?? anchor;
    }
    if (line.trim()) anchor = line.match(/^<a id="([\w-]+)"><\/a>$/)?.[1];
    if (!/^- \[[ xX]\]/.test(line)) continue;
    if (!group) throw Error(`Missing QA heading at ${index + 1}`);
    count.set(group, (count.get(group) ?? 0) + 1);
    const disposition = group === 'TXT-06' ? 'historical' : /^- \[[xX]\]/.test(line) ? 'manual-confirmed'
      : ['QA-04','OPEN-03','IMG-01','EXP-22b','BOOT-02','PDF-01','PDF-04','QA-06'].includes(group) || /多屏|双屏|托盘|副窗|双窗|隔离 QA|真实路径|系统默认应用|安装|系统打印|剪贴板|热键|触控|画图|讲述人|高对比|输入法|鼠标侧键|移动盘|OneDrive|SMB|打印预览|系统代理|跨屏|程序.*焦点|网络目录|休眠/.test(line)
        ? 'desktop-window' : /真实|目视|手感|瞬间|视觉|无闪烁/.test(line) ? 'sample-or-visual' : 'automation-candidate';
    checks.push({ key: `${group}:${count.get(group)}`, line: index + 1, disposition, evidence: [] });
  }
  return checks;
}

export async function save(out, report) {
  const checks = report.checklist;
  for (const check of checks) {
    check.evidence = report.results.filter(r => r.checks.includes(check.key)).map(r => ({
      journey: r.name, status: r.status,
    }));
  }
  const passed = report.results.filter(r => r.status === 'passed');
  const linked = checks.filter(c => c.evidence.length && c.evidence.every(e => e.status === 'passed'));
  const metrics = {};
  for (const result of passed) {
    for (const [key, value] of Object.entries(result.metricsMs)) (metrics[key] ??= []).push(value);
  }
  report.timingsMs = {};
  for (const [key, values] of Object.entries(metrics)) {
    values.sort((a,b) => a-b);
    const percentile = p => Math.round(values[Math.ceil(p * values.length)-1] * 10) / 10;
    report.timingsMs[key] = { n: values.length, p50: percentile(0.5), p95: percentile(0.95), max: percentile(1) };
  }
  report.summary = { journeys: report.results.length, passed: passed.length, checklistItems: checks.length,
    withSomeEvidence: linked.length, pendingOrFailed: checks.length - linked.length };
  report.remaining = {};
  for (const check of checks) {
    if (!linked.includes(check)) (report.remaining[check.disposition] ??= []).push(check.key);
  }
  const name = report.fullSuite ? 'report' : 'selection';
  await writeFile(join(out, name + '.json'), JSON.stringify(report, null, 2) + '\n');
}
