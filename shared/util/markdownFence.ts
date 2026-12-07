/** 能完整包住正文的围栏代码块：围栏比正文中最长的连续反引号多一个，至少三个。 */
export function fencedBlock(text: string, language = ''): string {
  const longestRun = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length))
  const fence = '`'.repeat(Math.max(3, longestRun + 1))
  return `${fence}${language}\n${text}\n${fence}`
}
