import mongoose from 'mongoose';
import dns from 'dns';

// mongodb+srv:// resolves the cluster via DNS SRV/TXT records through c-ares,
// which uses the OS-configured resolver. On some machines Node picks up a
// loopback resolver (127.0.0.1) left behind by a VPN/proxy/local DNS that
// isn't running, so SRV lookups fail with querySrv ECONNREFUSED even though
// the rest of the network resolves fine. Fall back to public resolvers in
// that case. Override with DNS_SERVERS=1.1.1.1,8.8.8.8 if needed.
function ensureUsableDnsResolvers() {
  let servers = [];
  try {
    servers = dns.getServers();
  } catch {
    servers = [];
  }
  const onlyLoopback =
    servers.length === 0 ||
    servers.every((s) => s.startsWith('127.') || s === '::1');
  if (!onlyLoopback && !process.env.DNS_SERVERS) return;

  const fallback = (process.env.DNS_SERVERS || '1.1.1.1,8.8.8.8')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  try {
    dns.setServers(fallback);
    console.warn(
      `[db] DNS resolvers were ${JSON.stringify(servers)} — overriding with ${JSON.stringify(fallback)} for SRV lookups`
    );
  } catch (err) {
    console.warn('[db] could not override DNS resolvers:', err.message);
  }
}

export async function connectDB() {
  const uri = process.env.MONGO_URI;
  if (!uri) {
    throw new Error('MONGO_URI is not set');
  }
  if (uri.startsWith('mongodb+srv://')) {
    ensureUsableDnsResolvers();
  }
  try {
    await mongoose.connect(uri, {
      serverSelectionTimeoutMS: 10000,
    });
    console.log('[db] connected to MongoDB');
  } catch (err) {
    console.error('[db] connection failed:', err.message);
    throw err;
  }
}

export default mongoose;
