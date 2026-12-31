'use strict';
// Synthetic fixture for 0.23.0: earlier versions under their module, new modules split out with lines (docs/44-split-lines.md in the workspace).
const zones = [{ key: 'old', title: '老点子和数据' }, { key: 'one', title: '新主线：两条先做', tone: 'focus' }, { key: 'two', title: '新主线：两条备选' }, { key: 'why', title: '凭什么信' }];
const table = (key, zone, title, rows, more = {}) => ({ key, kind: 'table', zone, title, cols: ['看点', '怎么讲'], rows, ...more });
const night = table('night', 'old', '《晚自习》：下课十分钟，喝一杯再回去', [['故事', '她每晚都是最后一个走'], ['揭晓', '保安给她留了一杯热的'], ['结尾', '明晚换她请保安']]);
const box = table('box', 'old', '《礼盒》：开学第一天，送给新同桌', [['故事', '两个人都不好意思先说话'], ['揭晓', '盒子里刚好两杯'], ['结尾', '第二天桌上多了一盒']]);
const hot = { key: 'hot', kind: 'chart', zone: 'old', title: '学生自己拍的，这三条最热', chart: 'bar', unit: '万', items: [{ name: '摇杯听声音', value: 820, mark: 'focus' }, { name: '杯底有字', value: 310 }, { name: '保安大叔', value: 120 }], source: '虚构数据，示例用' };
const line = (key, zone, title, rows, from) => table(key, zone, title, rows, { cols: ['一步步', '发生什么'], from });
const calls = [
  { sheet: { zones }, thread: [{ key: 'q', name: '拍什么故事' }, { key: 'plain', name: '只讲便宜', after: 'q', covers: ['night'] }, { key: 'pair', name: '同桌送礼', after: 'q', covers: ['box'] }], modules: [
    { key: 'top', kind: 'hero', title: '先拍两条故事，看学生愿不愿意转', date: '2026-12-31', stats: [{ value: '2', label: '条老故事' }, { value: '1月4日', label: '前交稿' }] },
    { key: 'ask', kind: 'decide', title: '先拍哪条？', options: [{ name: '晚自习', recommend: true }, { name: '礼盒' }] },
    table('night', 'old', '九块九，比旁边便宜三块', [['价格', '全街最低'], ['场景', '下课十分钟买到']]), box, hot,
    table('know', 'why', '问了四十个学生', [['会不会买', '三十一个说会'], ['在意什么', '价格排第一']]) ] },
  { thread: [{ key: 'plain', state: 'dropped', why: '隔壁降到八块，拼不过' }, { key: 'proof', name: '每句都配依据', after: 'q', covers: ['night'] }], modules: [
    table('night', 'old', '《晚自习》：前两个前提还没验证', [['她真的每晚最后走', '问过三个人，两个是'], ['保安真的会留门', '没问']]) ] },
  { thread: [{ key: 'proof', state: 'dropped', why: '太像报告，不像故事' }, { key: 'heat', name: '同桌故事加热点', after: 'pair', covers: ['box'] }], modules: [night,
    table('box', 'old', '《礼盒》：把最近热的都放进去', [['保安大叔：“喝完早点睡”', '学生自己拍的，评论都在夸'], ['同桌：“你先挑”', '老梗，热度一般'], ['班主任没收', '家长不喜欢'], ['社团摆摊', '和故事没关系'], ['校庆限定', '只有一天']]) ] },
  { thread: [{ key: 'heat', state: 'dropped', why: '按原来的故事拍就行' }], modules: [box,
    line('guard', 'one', '1 保安：喝完早点睡，今晚我值班', [['开头', '保安挨个敲门'], ['笑点', '“喝完早点睡。”自己先打哈欠'], ['结尾', '学生给他留了一杯']], { key: 'box', text: '喝完早点睡' }),
    line('shake', 'one', '2 摇杯：听声音就知道今天考得怎样', [['开头', '全班同时摇杯'], ['笑点', '只有一杯没声音'], ['结尾', '同桌把自己的倒给她']], { key: 'hot', text: '摇杯听声音' }),
    line('word', 'two', '3 杯底有字：喝完才看得到答案', [['开头', '她问杯子要不要表白'], ['笑点', '杯底写着“先写作业”'], ['结尾', '第二杯写着“去吧”']], { key: 'hot', text: '杯底有字' }),
    line('uncle', 'two', '4 大叔：他一晚上被拍了四百次', [['开头', '大叔学会了找角度'], ['结尾', '他反过来拍学生']], { key: 'hot', text: '保安大叔' }) ] },
  // 来源删掉，拆出去的还在：留一张灰卡；顺带一条归不了模块的
  { modules: [table('slogan', 'why', '三句口号先挑一句', [['“今晚先学到这里”', '像学生自己说的'], ['“提神不熬夜”', '像广告']])], thread: [{ key: 'say', name: '口号怎么写' }, { key: 'three', name: '三句口号选一句', after: 'say', covers: ['slogan'] }, { key: 'name', name: '叫什么名字' }, { key: 'green', name: '叫青禾', after: 'name', state: 'dropped', why: '有人注册了' }] },
  { remove: ['slogan'], thread: [{ key: 'three', state: 'dropped', why: '一句就够，另一句像广告' }], modules: [table('cup', 'two', '杯套只印一句：今晚先学到这里', [['印在哪', '杯套正面'], ['字多大', '一眼看到']], { from: { key: 'slogan', text: '今晚先学到这里' } })] },
];
module.exports = { calls };
