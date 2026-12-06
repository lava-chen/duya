import { tally, comparePair } from './metrics.mjs';
const n = (value,d=0) => Number.isFinite(value) ? value.toFixed(d) : '未报告';
const pct = (a,b) => Number.isFinite(a) && b>0 ? (100*a/b).toFixed(1)+'%' : '未报告';
const sum = (rows,k) => rows.reduce((s,r)=>s+r[k],0);
export function report(log,suite) {
  const rows=log.rows;
  const groups=(rows.some(r=>r.arm==='C')?['0','A','B','C']:['0','A','B']).map(arm=>{
    const rr=rows.filter(r=>r.arm===arm);
    return {arm,rr,ok:rr.filter(r=>r.correct).length,...tally(rr.flatMap(r=>r.requests)),
      complete_usage:rr.every(r=>Number.isFinite(r.tokens.total) && !r.error)};
  });
  const [base,a,b,c]=groups;
  const pairedHybrid=(c?.rr??[]).map(h=>[a.rr.find(x=>x.task===h.task&&x.repeat===h.repeat),h]).filter(([x])=>x);
  const matched=rows.filter(r=>r.arm==='A').map(r=>[r,rows.find(b=>b.arm==='B'&&b.task===r.task&&b.repeat===r.repeat)]).filter(p=>p[1]);
  const deltas=matched.filter(p=>p.every(x=>x.correct&&Number.isFinite(x.tokens.total)&&!x.error)).map(([a,b])=>a.tokens.total-b.tokens.total);
  const mean=deltas.length?deltas.reduce((s,r)=>s+r,0)/deltas.length:null;
  const breakEven=comparePair(log.offline?.total,mean,0);
  const failures = matched.filter(([a,b])=>a.correct&&!b.correct || a.history_calls < b.history_calls ||
    (Number.isFinite(a.tokens.total)&&Number.isFinite(b.tokens.total)&&a.tokens.total<b.tokens.total));
  const invalid=g=>g.rr.reduce((s,r)=>s+r.actions.filter(x=>x.status==='invalid').length,0);
  const noAnswer=g=>g.rr.filter(r=>r.answer===null).length;
  const controlIds=new Set(suite.tasks.filter(t=>t.kind==='control').map(t=>t.id));
  const controls=groups.map(g=>`${g.arm}: ${n(tally(g.rr.filter(r=>controlIds.has(r.task)).flatMap(r=>r.requests)).total)}`).join(' / ');
  const title=log.kind==='c1-approved'?'Dreaming C2 正式对照':'Dreaming C2 先导试跑（非 C1 验收）';
  return [
    '# '+title,'',
    '模型：`'+log.config.model+'`；温度 0；每任务上限 '+log.config.max_steps+' 步。任务/轮次配对，组间顺序轮换，同一轮共享种子。',
    log.kind==='c1-approved' ? 'B 组通过 C1 接口消费批准版本；对照 A 是同一清单下 C1 脱敏后的轨迹。' :
      '语料是基于 Duya 提交及真实问题重构的 5 组本地轨迹（含一个刻意植入的撤销对照），不是已关闭 Coding 会话导出。B 组使用批次 A 的 SQLite 有效视图，不是 C1 独立 Reader；预设夹具检查不是人工审核。不用于决定开放真实导入。',
    ...(c?['C 组：按需查询 Wiki 或直接检索同批轨迹。没有预填 Wiki 正文。',`C 对 A 配对：${pairedHybrid.filter(([a,c])=>!a.correct&&c.correct).length} 胜，${pairedHybrid.filter(([a,c])=>a.correct&&!c.correct).length} 负；实际两类工具都成功使用 ${c.rr.filter(r=>r.actions.some(x=>x.action==='page'&&x.status==='ok'&&x.ids.length)&&r.actions.some(x=>x.action==='search'&&x.status==='ok'&&x.ids.length)).length}/${c.rr.length}。`]:[]),
    '', '| 组 | 通过 | 检索调用（重复） | 工具步数（含启动索引） | 输入 | 实际缓存命中 | 可缓存前缀 | 输出 | 总 Token | 秒 |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
    ...groups.map(g=>`| ${g.arm} | ${g.ok}/${g.rr.length} | ${sum(g.rr,'history_calls')} (${sum(g.rr,'repeat_history_calls')}) | ${g.rr.reduce((s,r)=>s+r.actions.length+Number(r.arm==='B'),0)} | ${n(g.input)} | ${n(g.cached)} / ${pct(g.cached,g.input)} | ${n(g.cacheable)} / ${pct(g.cacheable,g.input)} | ${n(g.output)} | ${n(g.total)} | ${n(sum(g.rr,'elapsed_ms')/1000,1)} |`),
    '', '工具步数不含最终作答，B 每次启动索引计 1 次。重复检索指相同查询词集或结果全部见过；首轮索引成本已计入输入。缓存按模型端返回的 Token 加权，不把实际命中当作可缓存前缀。端点的跨请求缓存无法隔离时，缓存率只作描述，不据此推断增益。',
    '', '协议失配（无效工具步数 / 无最终答案轮次）：'+groups.map(g=>`${g.arm}: ${invalid(g)} / ${noAnswer(g)}`).join('，')+'。因格式失败而耗尽预算不等于搜不到证据；应先用同一原生工具协议或同一 JSON 约束重测。',
    '无关控制题总 Token：'+controls+'。对照题不应因为启动索引而被错误引导。',
    '', '## 逐题（通过数 / 轮数）','',
    '| 任务 | 类型 | '+groups.map(g=>g.arm).join(' | ')+' |', '|---|---|'+groups.map(()=> '---:|').join(''),
    ...suite.tasks.map(t=>`| ${t.id} | ${t.kind} | ${groups.map(g=>{const rr=g.rr.filter(r=>r.task===t.id);return rr.filter(r=>r.correct).length+'/'+rr.length;}).join(' | ')} |`),
    '', '## B 劣于 A 的逐轮记录','',
    ...(failures.length?failures.map(([a,b])=>`- **${a.task}·第 ${a.repeat+1} 轮**：A ${a.outcome} / B ${b.outcome}；检索 ${a.history_calls} / ${b.history_calls}；Token ${n(a.tokens.total)} / ${n(b.tokens.total)}。`+
      (a.correct&&!b.correct ? (b.error ? ' 执行未完成（'+b.error+'）。' : b.outcome==='stale_outcome' || b.outcome==='revoked_claim' ? ' 输出命中预注册的过时/撤销陷阱。' :
        b.history_calls===0 ? ' B 未按需读取正文；见任务原始回答，不能据此归为索引召回失败。' :
        b.history_support_retrieved===false ? ' 没检索到预标注证据；区分索引条目缺失和模型选错需检查原始记录。' : ' 检索后仍答错或格式不合，详见标记的模型原始输出。') :
        n(a.tokens.total) !== '未报告' && Number.isFinite(b.tokens.total)&&a.tokens.total<b.tokens.total && b.history_calls===0 ? ' 未读取正文，仍承担启动索引及不同提示的成本。' : ' 额外开销见逐步记录。'))
      : ['- 无。']),
    '', '## 覆盖与缺失','',
    ...groups.map(g=>`- ${g.arm}：用量${g.complete_usage?'完整':'部分缺失'}；显式过时结论 ${g.rr.filter(r=>r.outcome==='stale_outcome').length}，已撤销结论 ${g.rr.filter(r=>r.outcome==='revoked_claim').length}。`),
    '', '## 离线构建与回本','',
    '- 离线提取/合并：'+n(log.offline?.total)+' Token。提取 '+n(log.offline?.extract_ms,1)+' ms；人工审查 '+n(log.offline?.human_review_seconds,1)+' 秒；发布/撤销 '+n(log.offline?.publish_and_revoke_ms,1)+' ms。夹具校验不是人工时间。',
    '- A/B 均正确且用量完整的配对：'+deltas.length+'；每任务 B 平均节约 '+n(mean,1)+' Token；Token 回本任务数：'+(breakEven??'不可估算或无正收益')+'。',
    '- 此回本口径不折算人工成本或延迟，不以少答错题换取 Token 优势。少量任务上的重复轮次不是新的独立样本。',
    '', '## 工程判断','',
    log.kind!=='c1-approved' ? '不建议用本次试跑放开真实导入。用 C1 的真实导出和人工批准重新固定任务与判分，再比较两阶段读是否能改善纠正/撤销任务，以及常驻索引对无关任务的成本。' :
      '以独立任务、错误归因和配对用量做决策；不得仅凭整体均值开放默认导入。',
    '',`注：0 组 ${base.complete_usage?'':'部分请求不完整；'}只用相同的当前项目文件。完整回答、用量与错误见 runs.json。`
  ].join('\n')+'\n';
}
