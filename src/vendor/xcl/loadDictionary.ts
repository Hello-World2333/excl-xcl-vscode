import fs from 'node:fs';
import { dictionaryFromEntries, type Dictionary, type WordEntry } from './dictionary.ts';

/** Node 端加载 XCL 词典（与 @linyun-host/xcl 的 loadDictionary 等价，支持路径字符串或 URL）。 */
export function loadDictionary(dataPath: string | URL): Dictionary {
  const raw = JSON.parse(fs.readFileSync(dataPath, 'utf8')) as WordEntry[];
  return dictionaryFromEntries(raw);
}
