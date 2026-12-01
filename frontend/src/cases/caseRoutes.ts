export type CaseRoute =
  | { kind: 'directory' }
  | { kind: 'case'; caseId: string }
  | { kind: 'invalid' };

export const casePath = (id: string) => `/cases/${encodeURIComponent(id)}`;

export function readCaseRoute(pathname: string): CaseRoute {
  if (pathname === '/' || pathname === '/cases' || pathname === '/cases/') {
    return { kind: 'directory' };
  }
  const match = /^\/cases\/([^/]+)\/?$/.exec(pathname);
  if (match) {
    try {
      return { kind: 'case', caseId: decodeURIComponent(match[1]) };
    } catch {
      return { kind: 'invalid' };
    }
  }
  return { kind: 'invalid' };
}
