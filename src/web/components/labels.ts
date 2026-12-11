export const CONN_LABEL: Record<string, string> = { disconnected: '未连接', connecting: '连接中', handshaking: '握手中', loading: '加载世界', ready: '可操作', lost: '断开', error: '错误' };
export const TASK_LABEL: Record<string, string> = { idle: '待运行', running: '运行', waiting: '等待条件', paused: '人工暂停', event: '事件处理中', failed: '失败暂停', completed: '完成', cancelled: '取消' };
export const OP_LABEL: Record<string, string> = { requested: '已请求', pending: '等待确认', done: '已完成', rejected: '被拒绝', unknown: '结果未知' };
export const MOVE_LABEL: Record<string, string> = { none: '', chunk_not_loaded: '所在/前方区块未加载：已停止移动，等待地形', unknown_collision: '前方方块碰撞未知：已停止受影响的移动', awaiting_teleport_confirm: '等待传送确认', not_spawned: '尚未出生' };
