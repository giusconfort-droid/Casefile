// Limits are enforced in the app; prices are display-only until a payment
// provider is connected (see README).
const PLANS = {
  solo: {
    id: 'solo',
    name: 'Solo',
    price: 0,
    blurb: 'Per il professionista che lavora da solo.',
    maxUsers: 1,
    maxOpenMatters: 5,
    features: ['1 utente', '5 pratiche aperte', 'Scadenze e registrazione ore', 'Verifica conflitti'],
  },
  practice: {
    id: 'practice',
    name: 'Team',
    price: 29,
    blurb: 'Per i piccoli studi che condividono le pratiche.',
    maxUsers: 10,
    maxOpenMatters: Infinity,
    features: ['Fino a 10 utenti', 'Pratiche illimitate', 'Esportazione delle ore da fatturare', 'Tutto ciò che include Solo'],
  },
  firm: {
    id: 'firm',
    name: 'Studio',
    price: 59,
    blurb: 'Per gli studi che non vogliono limiti di utenti.',
    maxUsers: Infinity,
    maxOpenMatters: Infinity,
    features: ['Utenti illimitati', 'Pratiche illimitate', 'Tutto ciò che include Team'],
  },
};

module.exports = { PLANS };
