export async function api<T = any>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers)
  if (typeof options.body === 'string') headers.set('Content-Type', 'application/json')
  const res = await fetch('/api' + path, { ...options, headers })
  const data = await res.json().catch(() => null)
  if (!res.ok) {
    if (res.status === 401 && path != '/login') window.dispatchEvent(new Event('expired'))
    const msg = data?.detail
    throw new Error(
      typeof msg === 'string'
        ? msg
        : Array.isArray(msg)
          ? '请检查输入格式 · ' + msg.map((m: any) => m.loc?.at(-1)).join('、')
          : '请求失败，请重试'
    )
  }
  return data as T
}
export const send = (path: string, data: any, method = 'POST') =>
  api(path, { method, body: JSON.stringify(data) })
export type Props = { user: any; page: string; param: string; go: (page: string, param?: string) => void }
export const dateTime = (v: any) =>
  v ? new Date(v).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).slice(0, 16) : '—'
export const roles: any = {
  admin: '系统管理员',
  supervisor: '质量主管',
  inspector: '检验员',
  assembler: '装配员',
  engineer: '技术只读',
  service: '售后只读',
}
