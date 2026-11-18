/**
 * 科研/技术段落判定。
 *
 * 移植自日记项目的标点检查脚本：代码、公式、文件路径、数据密度高的段落里，
 * 中文标点规则会大量误报（`.NET` 被当成半个句号、`(-1,-1)` 被当成括号不配对），
 * 所以这类段落整段不查标点与空格。判定只求「宁可少查，不要吵」。
 */

const _AL = "(?<![A-Za-z0-9])";
const _AR = "(?![A-Za-z0-9])";

const TECH_EXT = new RegExp(
  "\\.(?:m|py|csv|nc|nc4|txt|json|mat|png|jpe?g|mp4|sh|bat|exe|docx?|xlsx?|pdf|zip|hdf|ipynb)" + _AR,
  "i",
);
const TECH_PATH = /[A-Za-z]:\\|(?:^|\s)\/(?:home|mnt|usr|var|tmp)\/|https?:\/\/|\\\\/;
const TECH_FUNC = new RegExp(
  _AL + "(?:tan|sin|cos|log|exp|sqrt|abs|max|min|mean|std|sum|import|def|print|return|create|read|write|open)\\s*\\(",
  "i",
);
const TECH_SQL = new RegExp(_AL + "(?:SELECT|FROM|WHERE|LIKE|INSERT|UPDATE|JOIN)" + _AR, "i");
const TECH_LANG = new RegExp(
  _AL + "(?:Python|MATLAB|IDL|Fortran|Java|C\\+\\+|SQL|NetCDF|GRIB|HDF5?|Linux|Docker|Git|CUDA|TensorFlow|PyTorch)" + _AR,
  "i",
);
const TECH_ASSIGN = /[A-Za-z_]\w*\s*=\s*["'0-9]/;
const TECH_MODEL = new RegExp(_AL + "[A-Z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)+" + _AR);
const TECH_CHEM = /(?<![A-Za-z0-9])[A-Z]{1,2}\d+(?![0-9])/;
const TECH_COORD = /\(\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*\)/;
const ASCII_TOKEN = /[A-Za-z][A-Za-z0-9_.\-]{3,}/g;
const TECH_SYMS = new Set("=_/\\[]{}<>%^|~`°±×÷");

/**
 * 单个汉字判定，与 xml.countHanzi 的口径保持一致。
 * @param {string} char - 待判字符。
 * @returns {boolean} 是否汉字。
 */
export function isCjk(char) {
  if (!char) return false;
  const code = char.codePointAt(0);
  return (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    code >= 0x20000
  );
}

/**
 * 粗略判断是不是科研/技术日志段落。
 * @param {string} text - 段落文本。
 * @returns {boolean} 是否按技术段落处理。
 */
export function isTechnical(text) {
  const chars = Array.from(String(text));
  let cjk = 0;
  let en = 0;
  let dg = 0;
  let sym = 0;
  for (const char of chars) {
    if (isCjk(char)) cjk += 1;
    else if (char.charCodeAt(0) < 128 && /[A-Za-z]/.test(char)) en += 1;
    else if (char.charCodeAt(0) < 128 && /[0-9]/.test(char)) dg += 1;
    else if (TECH_SYMS.has(char)) sym += 1;
  }
  const dens = (en + dg + sym) / Math.max(1, cjk);
  const ext = (text.match(TECH_EXT) ?? []).length + (text.match(TECH_PATH) ?? []).length;
  const longToks = (text.match(ASCII_TOKEN) ?? []).filter(
    (token) => token.length >= 5 && (token.includes("_") || /[0-9]/.test(token) || token.includes(".")),
  ).length;

  return Boolean(
    ext ||
      TECH_FUNC.test(text) ||
      TECH_SQL.test(text) ||
      TECH_LANG.test(text) ||
      TECH_ASSIGN.test(text) ||
      longToks >= 2 ||
      sym >= 5 ||
      (cjk >= 100 && dens >= 0.25) ||
      (dg >= 15 && cjk < 200) ||
      (dg >= 30 && dens >= 0.1) ||
      TECH_MODEL.test(text) ||
      TECH_CHEM.test(text) ||
      TECH_COORD.test(text),
  );
}
