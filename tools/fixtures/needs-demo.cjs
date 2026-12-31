'use strict';
// Synthetic fixture for 0.22.0 Requirements Checklist (要求清单) verification.
const need = (key, text, from, more = {}) => ({ key, ...(text !== undefined ? { text } : {}), ...(from ? { from } : {}), ...more });
const words = [
  '新茶要晚上也能喝，咖啡因要低',
  '先在城东两所学校试，别铺太开',
  '进度如何',
  '海报用蓝色，字要大',
  '每天备八十杯',
  '不要做办公室团购了',
  '海报还是改成绿色吧，和杯子一个颜色',
  '每天改成一百二十杯，周五加二十',
  '杯身要印“不熬夜”，家长看得到',
  '第一周每天晚上九点把卖了多少杯发给我',
];
const calls = [
  {
    notNeeds: ['m3'],
    needs: [
      need('late', '晚上能喝：每杯咖啡因不超过 30 毫克', ['m1']),
      need('two', '只在城东两所学校试', ['m2']),
      need('color', '海报用蓝色', ['m4']),
      need('big', '海报标题三米外看得清', ['m4']),
      need('cups', '每天备 80 杯', ['m5']),
      need('office', '做办公室团购', ['m6']),
      need('office', '做办公室团购', ['m6'], { state: 'dropped', why: '起送量太大，用户说不做了' }),
      need('color', '海报用绿色，和杯子同一个色号', ['m7']),
      need('cups', '每天备 120 杯，周五 140 杯', ['m8']),
      need('cup', '杯身印“不熬夜”，正面能看到', ['m9']),
      need('report', '第一周每晚九点发当天销量', ['m10']),
    ],
  },
  {
    needs: [
      need('two', undefined, undefined, { state: 'done', why: '两所都签了摆摊许可，日期 1 月 6 日' }),
      need('cup', undefined, undefined, { state: 'done', why: '打样杯拍照看过，正面能看到' }),
    ],
  },
];
module.exports = { words, calls };
