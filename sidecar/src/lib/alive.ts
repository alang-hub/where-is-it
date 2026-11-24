/**
 * 「物品仍在库中」的 SQL 片段
 *
 * 单独放一个零依赖模块，是为了避免 items.ts 和 places.ts 互相 import
 * 形成循环（循环在 ESM 里能跑，但会变成靠求值顺序的隐式约定，改一处就炸）。
 *
 * 为什么需要这些片段：
 * item_current 视图只保存「由事件流推导出的当前位置」，
 * 它**不知道 items.deleted_at**。软删除的物品依然占着 item_current 的一行。
 * 于是任何直接 `COUNT(*) FROM item_current` 都会把删掉的东西算进去，
 * 而列表、搜索、首页又都把它们过滤掉了——两边数字对不上：
 *
 *   - 位置卡片写「3 件」，点进去只有 1 件
 *   - 明明删光了，删位置却报「这个位置里还有 2 件东西」
 *
 * 软删除是 owner 可恢复的，所以不能把它从 item_current 里清掉，
 * 只能在每次统计时显式排除。
 */

/**
 * 统计位置里的件数时拼进 WHERE 的条件（要求 item_current 有别名）。
 * 三个维度：有位置、没被标记丢弃、没被软删除。
 */
export const ALIVE_IN_PLACE = (icAlias = 'ic'): string =>
  `${icAlias}.place_id IS NOT NULL
   AND COALESCE(${icAlias}.last_type, '') != 'discard'
   AND EXISTS (SELECT 1 FROM items ix WHERE ix.id = ${icAlias}.item_id AND ix.deleted_at IS NULL)`;

/**
 * 「这行物品本身还在」——用于已经 join 了 items（别名 i）和
 * item_current（别名 ic）的查询。
 *
 * 保持成字符串常量而不是函数：items.ts 里已有若干调用点直接把它拼进 SQL，
 * 改成函数会让每一处都必须跟着加括号调用，漏一个就是 SQL 语法错误。
 * 别名的约定（i / ic）在 ITEM_SELECT 里已经固定，不需要参数化。
 */
export const ITEM_ALIVE = `(i.deleted_at IS NULL AND COALESCE(ic.last_type, '') != 'discard')`;

/** 子查询形式，用于不给 item_current 起别名的场合 */
export const ITEM_ALIVE_SUBQ = (alias = 'i'): string =>
  `(${alias}.deleted_at IS NULL AND NOT EXISTS (
     SELECT 1 FROM item_current ic2
     WHERE ic2.item_id = ${alias}.id AND ic2.last_type = 'discard'
   ))`;