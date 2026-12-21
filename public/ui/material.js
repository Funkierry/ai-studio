import { api } from './format.js';

export const MAX_REFS = 80000;
export const FILES = '.docx,.xlsx,.txt,.md,.csv,.tsv,.json,.log,.js,.mjs,.py,.html,.css,.sql,.xml,.yaml,.yml';
export async function readMaterial(file) {
  const invalid = message => { throw new Error(`${file.name} · ${message}`); };
  if (!FILES.split(',').includes('.' + file.name.split('.').pop().toLowerCase())) invalid('请使用 Word、Excel 或纯文本文件');
  if (file.size > 3 * 1024 * 1024) invalid('单个文件最多 3 MB');
  if (/\.(docx|xlsx)$/i.test(file.name)) {
    const base64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.onerror = () => reject(new Error('无法读取文件，请重新选择'));
      reader.readAsDataURL(file);
    });
    return api('/api/workspace/material', { name: file.name, base64 });
  }
  const data = await file.arrayBuffer();
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(data); }
  catch { invalid('请另存为 UTF-8 编码，或直接粘贴正文'); }
  if (text.includes('\0') || !text.trim()) invalid('文件为空或包含二进制内容');
  return { text, warnings: [] };
}

export function staffOptions(employees, models) {
  return employees.map(e => {
    const type = e.profile?.type || e.id, mode = e.profile?.connection;
    const provider = models.providers?.[mode ? models.connections?.[mode]?.[type] : models.types?.[type]];
    return { ...e, ready: !!(models.fake || provider?.configured), provider,
      connectionLabel: models.fake ? '测试替身' : provider ? `${provider.connection === 'local' ? '本机' : 'API'} · ${provider.name.replace('（本机）', '')}` : '未接入' };
  });
}

export const templates = [
  { label: '会议纪要', kind: 'doc', goal: '把参考资料中的会议记录整理为团队可直接使用的纪要。先列已确定的决策，再用表格列行动项、负责人、截止日和验收条件，最后列待决定的问题。', criteria: '区分已达成的决定和提议，缺失信息写“待确认”。\n每项任务保留原始负责人和时间，不新增承诺。' },
  { label: '数据周报', kind: 'doc', goal: '根据参考资料写给团队负责人的业务周报。先概述关键变化，再用表格展示指标、本期、上期、变化和口径，最后给出按优先级排列的行动建议。', criteria: '只使用可从原始资料核算的数字，解释缺失值和分母为零的情况。\n区分事实与推测，给出验证建议。' },
  { label: '产品方案', kind: 'doc', goal: '把需求和用户反馈整理成可供开发评审的产品方案，写清楚使用场景、现状和目标、最小可交付范围、交互流程与异常处理。', criteria: '用表格列优先级、场景、操作和可验证的结果。\n区分已确认的需求与需要进一步验证的假设。' },
  { label: '报价工具', kind: 'code', goal: '制作一个离线项目报价计算器。输入工时、每小时费率和减免百分比，显示原价、优惠和应付金额，支持重置和复制报价。电脑和手机都能用。', criteria: '8 小时、费率 150 元、减免 10% 时应付 1080 元。\n阻止负数和无效输入，测试舍入与边界。' },
  { label: '任务看板', kind: 'team', goal: '开发轻量任务看板。三列分别显示待办、进行中、已完成。可以增删改任务、切换状态、搜索和按标签筛选。', criteria: '后端持久化保存，重启不丢数据。\n测试新增、筛选、状态切换、删除和空列表重启。' },
];
