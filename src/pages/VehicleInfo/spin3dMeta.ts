// 由 scripts/gen_forklift_spin3d.py 產生，請勿手動修改

/** 自旋立體圖的參數 */
export const SPIN3D = {
  angles: 8,
  /** 每升 1 格，圖層往上移圖片高度的幾 %（CSS translateY） */
  liftPercent: 1.8168,
  /** 圖片尺寸（px）；車身在下方，上方空白給升起的夾具與圖示 */
  width: 208,
  height: 286,
  /** 牙叉高度 0~3 各升幾格（夾具門架、貨箱、擋板跟著升） */
  levelLift: [0, 4, 7, 10],
  /** 夾臂第 0~5 張相對夾緊位置升幾格 */
  clampLift: [10, 8, 6, 4, 2, 0],
  /** 每個角度的圖層順序（由下到上） */
  order: [["fork", "baffle", "body", "clampm", "clampb"], ["body", "fork", "baffle", "clampm", "clampb"], ["body", "fork", "baffle", "clampm", "clampb"], ["body", "fork", "baffle", "clampm", "clampb"], ["fork", "baffle", "body", "clampm", "clampb"], ["fork", "clampm", "clampb", "baffle", "body"], ["clampm", "clampb", "fork", "baffle", "body"], ["fork", "clampm", "clampb", "baffle", "body"]],
} as const
