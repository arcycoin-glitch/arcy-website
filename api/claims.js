const core = require('../lib/core');
const { CHAIN_CONFIG } = require('../search/server/lib/chains');

const reasonCode = 'NO_ATTRIBUTED_PROJECT_STATEMENTS';
const reason = 'No attributed project statements supplied for comparison. No comparisons performed.';
const respond = core.route(async (_address, req) => ({
  chainId: req.query.chain ? CHAIN_CONFIG[req.query.chain === 'pons' ? 'robinhood' : req.query.chain].chainId : core.CHAIN,
  status: 'NO_CLAIMS_SUPPLIED',
  statusId: 'NO_CLAIMS_SUPPLIED',
  dataState: 'SOURCE_HAS_NO_DATA',
  reasonCode,
  fields: Object.fromEntries(['checked', 'verified', 'mismatch', 'unverified'].map(key => [
    key,
    { ...core.unknown('No attributed project statements supplied.', reasonCode, 'SOURCE_HAS_NO_DATA'), source: 'Project statements' }
  ])),
  counts: { checked: null, verified: null, mismatch: null, unverified: null },
  comparisons: [],
  reason
}));

module.exports = async (req, res) => {
  const network = req.query?.chain;
  if ((!req.method || req.method === 'GET') && network !== undefined &&
      (typeof network !== 'string' || (network !== 'pons' && !Object.hasOwn(CHAIN_CONFIG, network)))) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(400).json({ ok: false, error: 'UNSUPPORTED_CHAIN' });
  }
  return respond(req, res);
};
