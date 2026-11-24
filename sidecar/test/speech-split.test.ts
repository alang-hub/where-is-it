/**
 * 语音文本处理的单元测试
 *
 * 直接 import 真实的纯函数模块（speech-text.ts），
 * 不依赖 expo 原生模块，也不需要从源码里抠函数。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { splitSpokenItems, guessCategory } from '../../app/app/src/speech-text.ts';

describe('语音拆成多件', () => {
  test('顿号分隔', () => {
    assert.deepEqual(splitSpokenItems('护照、户口本、身份证'), ['护照', '户口本', '身份证']);
  });

  test('逗号分隔（中英文）', () => {
    assert.deepEqual(splitSpokenItems('护照，户口本，身份证'), ['护照', '户口本', '身份证']);
    assert.deepEqual(splitSpokenItems('护照,户口本,身份证'), ['护照', '户口本', '身份证']);
  });

  test('口语连接词', () => {
    assert.deepEqual(splitSpokenItems('数据线和网线以及转接头'), ['数据线', '网线', '转接头']);
    assert.deepEqual(splitSpokenItems('护照还有户口本'), ['护照', '户口本']);
  });

  test('空格分隔（用户停顿的地方）', () => {
    assert.deepEqual(splitSpokenItems('螺丝刀 扳手 还有卷尺'), ['螺丝刀', '扳手', '卷尺']);
    assert.deepEqual(splitSpokenItems('羽绒服 毛衣 围巾'), ['羽绒服', '毛衣', '围巾']);
  });

  test('去掉量词前缀', () => {
    assert.deepEqual(splitSpokenItems('三件T恤'), ['T恤']);
    assert.deepEqual(splitSpokenItems('两个充电头'), ['充电头']);
    assert.deepEqual(splitSpokenItems('五个本子'), ['本子']);
  });

  test('单件不硬拆', () => {
    assert.deepEqual(splitSpokenItems('护照'), ['护照']);
    assert.deepEqual(splitSpokenItems('放在衣柜里的毛衣'), ['放在衣柜里的毛衣']);
  });

  test('空输入返回空数组', () => {
    assert.deepEqual(splitSpokenItems(''), []);
    assert.deepEqual(splitSpokenItems('   '), []);
  });

  test('超长输入被丢弃（防脏数据）', () => {
    assert.deepEqual(splitSpokenItems('x'.repeat(300)), []);
  });

  test('「和平」不被误切成两段', () => {
    const r = splitSpokenItems('和平鸽摆件');
    assert.equal(r.length, 1, '「和平鸽摆件」不该被切成两段');
  });

  test('连续标点不产生空行', () => {
    assert.deepEqual(splitSpokenItems('护照、、户口本'), ['护照', '户口本']);
  });
});

describe('分类猜测', () => {
  const cases: [string, string][] = [
    ['Type-C数据线', '线材'],
    ['网线', '线材'],
    ['白色充电头', '电源'],
    ['充电宝', '电源'],
    ['螺丝刀套装', '工具'],
    ['卷尺', '工具'],
    ['羽绒服', '衣物'],
    ['围巾', '衣物'],
    ['护照', '文件'],
    ['身份证', '文件'],
    ['感冒药', '药品'],
    ['咖啡豆', '食品'],
    ['锅铲', '厨具'],
    ['碗', '厨具'],
    ['移动硬盘', '电子'],
    ['U盘', '电子'],
    ['鼠标', '电子'],
    ['洗发水', '洗护'],
    ['笔记本', '文具'],
    ['一个奇怪的东西', '其他'],
  ];

  for (const [input, expect] of cases) {
    test(`「${input}」→ ${expect}`, () => {
      assert.equal(guessCategory(input), expect);
    });
  }

  test('硬盘不会被判成厨具（单字「盘」的坑）', () => {
    assert.equal(guessCategory('移动硬盘'), '电子');
    assert.equal(guessCategory('硬盘'), '电子');
    assert.equal(guessCategory('光盘'), '电子');
    // 真正的餐具仍应判成厨具
    assert.equal(guessCategory('盘子'), '厨具');
  });
});
