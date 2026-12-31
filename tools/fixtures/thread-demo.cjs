'use strict';
// Synthetic fixture for 0.22.0 Idea Trail (思路线) verification.
const zones = [{ key: 'story', title: '主打什么' }, { key: 'proof', title: '凭什么信' }, { key: 'plan', title: '怎么上线', tone: 'focus' }];
const table = (key, zone, title, rows, more = {}) => ({ key, kind: 'table', zone, title, cols: ['看点', '怎么讲'], rows, ...more });
const calls = [
  { sheet: { zones }, thread: [{ key: 'q', name: '新茶主打什么' }, { key: 'cheap', name: '学生价奶茶', after: 'q', covers: ['a', 'top'] }], modules: [
    { key: 'top', kind: 'hero', title: '先做学生价奶茶，三天铺开', sub: '便宜、好喝、下课就能买' },
    { key: 'ask', kind: 'decide', title: '先在哪几所学校试', options: [{ name: '城东两所', recommend: true }, { name: '城西一所' }] },
    table('a', 'story', '便宜是第一眼的理由', [['价格', '九块九，比旁边便宜三块'], ['场景', '下课十分钟买到']]),
    table('b', 'proof', '问了四十个学生', [['会不会买', '三十一个说会'], ['在意什么', '价格排第一']]),
    { key: 'c', kind: 'steps', zone: 'plan', title: '三步上线', items: [{ name: '选址', mark: 'ok' }, { name: '试卖', mark: 'focus' }, { name: '铺开' }] }] },
  { thread: [{ key: 'cheap', state: 'dropped', why: '隔壁降到八块，拼不过', covers: ['a', 'top'] }, { key: 'night', name: '晚自习不犯困', after: 'q', covers: ['a', 'top'] }], modules: [
    { key: 'top', kind: 'hero', title: '改讲晚自习喝了不犯困', sub: '低糖、提神、八点以后也能喝' },
    table('a', 'story', '晚上八点没人卖这个', [['人群', '高三和考研的'], ['场景', '晚自习课间，走路两分钟']])] },
  { thread: [{ key: 'where', name: '先在哪试' }, { key: 'east', name: '城东两所', after: 'where', why: '老师同意摆摊', covers: ['ask'] }], modules: [
    { key: 'ask', kind: 'decide', title: '包装写提神还是写不熬夜', text: '学生喜欢前一个，家长喜欢后一个。', options: [{ name: '写不熬夜', text: '家长掏钱', recommend: true }, { name: '写提神' }] }] },
  { thread: [{ key: 'box', name: '办公室团购', after: 'q', state: 'dropped', why: '起送量太大，做不来' }, { key: 'gift', name: '开学礼盒', after: 'q', why: '只在九月卖' }, { key: 'word', name: '包装写哪句', after: 'night', state: 'ask', why: '推荐写不熬夜', covers: ['ask'] }] },
  { thread: [{ key: 'word', state: 'on', name: '包装写“不熬夜”', why: '家长掏钱', covers: ['ask'] }, { key: 'sticker', name: '杯子贴打卡纸', after: 'word', state: 'dropped', why: '一杯多花四毛' }], modules: [
    { key: 'ask', kind: 'decide', title: '第一周备多少杯', options: [{ name: '每天八十杯', recommend: true }, { name: '每天一百五十杯' }] }] },
];
module.exports = { calls };
