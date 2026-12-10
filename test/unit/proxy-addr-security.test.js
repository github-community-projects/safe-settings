const proxyaddr = require('proxy-addr')

describe('proxy-addr IPv4-mapped trust subnets', () => {
  it.each(['::ffff:10.0.0.0/8', '::/1'])('does not trust IPv4 clients for %s', subnet => {
    const trust = proxyaddr.compile(subnet)
    const req = {
      socket: { remoteAddress: '203.0.113.1' },
      headers: { 'x-forwarded-for': '10.1.2.3' }
    }

    expect(trust('10.1.2.3')).toBe(false)
    expect(trust('203.0.113.1')).toBe(false)
    expect(proxyaddr(req, trust)).toBe('203.0.113.1')
  })

  it.each(['::ffff:10.0.0.0/104', '10.0.0.0/8'])('preserves IPv4 subnet matching for %s', subnet => {
    const trust = proxyaddr.compile(subnet)

    expect(trust('10.1.2.3')).toBe(true)
    expect(trust('203.0.113.1')).toBe(false)
  })
})
