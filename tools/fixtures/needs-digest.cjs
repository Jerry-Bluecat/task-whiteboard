// 「要求」归总的虚构样板：页面和测试共用
const need = (key, text, extra = {}) => ({ key, text, ...extra });
module.exports = {
  needs: [
    need('talk', '先问四十个学生晚上为什么买茶'), need('price', '查旁边三家店的价钱'), need('rivals', '看看别家卖点有没有撞'),
    need('night', '主打晚自习，不谈便宜'), need('names', '想三个新名字备选'), need('poster', '海报写清几点到几点有人'),
    need('where', '摆两所学校门口'), need('team', '每晚两个人看摊'), need('cups', '每天做 120 杯，周五 140 杯'),
    need('budget', '四周花费不超过 8000 元', { state: 'done', why: '采购单合计 7,640 元' }),
    need('noppt', '不做 PPT，只写一页纸', { state: 'rule' }), need('ask', '问卷不收手机号', { state: 'rule' }),
    need('office', '卖给办公室', { state: 'dropped', why: '起订量太大' }),
  ],
  summary: {
    text: '先弄清学生晚上为什么买茶，再定主打：只说晚自习，不谈便宜。然后在两所学校门口各摆一摊，每晚两人看着，每天 120 杯、周五 140 杯。最后写成一页纸。',
    better: '先在一所学校试一周，卖得动再开第二摊，少压一半的货。',
    ask: '海报上写到晚上九点还是十点？',
    groups: [
      { name: '问清楚', how: '问四十个学生，同时查旁边三家的价钱和卖点', view: '最先做，主打什么要靠它定', needs: ['talk', 'price', 'rivals'] },
      { name: '定主打', how: '只讲晚自习，名字出三个备选', view: '等问完再定', needs: ['night', 'names'] },
      { name: '摆摊', how: '两所学校门口各一摊，每晚两人，每天 120 杯、周五 140 杯', view: '海报时间没定，要你说一声', ask: true, needs: ['where', 'team', 'cups', 'poster', 'budget'] },
    ],
  },
};
