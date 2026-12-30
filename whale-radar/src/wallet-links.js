import { isAddress } from './strategy/instructions.js';

export function walletPortfolio(wallet) {
  return isAddress(wallet) ? 'https://app.lpagent.io/portfolio?address=' + encodeURIComponent(wallet) + '&chain=SOL' : null;
}

export const telegramEscape = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function telegramWallet(wallet) {
  const portfolio = walletPortfolio(wallet);
  return portfolio ? '<a href="' + telegramEscape(portfolio) + '">' + wallet + '</a>' : telegramEscape(wallet);
}
