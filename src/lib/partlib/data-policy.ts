export type Source = 'easyeda' | 'jlcpcb' | 'oshwhub' | 'jlc-cn' | 'catalog' | 'local-parts' | 'dfm-local';

export function enabled(source: Source) {
  return (process.env.WISH_AUTHORIZED_SOURCES ?? '').split(',').some(item => item.trim() === source);
}

export function requireSource(source: Source) {
  if (!enabled(source)) throw Error(source + ' disabled：需先确认相应授权，再配置 WISH_AUTHORIZED_SOURCES');
}
