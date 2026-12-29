import type { CenterMediaProfile, NormalizedForecast } from '../types';

const CENTER_MEDIA_BY_ID: Record<string, CenterMediaProfile> = {
  CAIC: {
    centerName: 'Colorado Avalanche Information Center',
    instagramHandle: '@coavalancheinfo',
    instagramUrl: 'https://www.instagram.com/coavalancheinfo/',
    youtubeChannelId: 'UClWfJn2RuwS63c7G85sT3RQ',
    youtubeUrl: 'https://www.youtube.com/channel/UClWfJn2RuwS63c7G85sT3RQ',
    youtubeLabel: 'Friends of CAIC Videos',
    observationsUrl: 'https://avalanche.state.co.us/observations/avalanches',
    observationsLabel: 'CAIC Avalanche Explorer',
  },
  NWAC: {
    centerName: 'Northwest Avalanche Center',
    instagramHandle: '@nwacus',
    instagramUrl: 'https://www.instagram.com/nwacus/',
    youtubeChannelId: 'UCXKN3Cu9rnnkukkiUUgjzFQ',
    youtubeUrl: 'https://www.youtube.com/channel/UCXKN3Cu9rnnkukkiUUgjzFQ',
    youtubeLabel: 'NWAC Video Briefings',
    observationsUrl: 'https://nwac.us/observations/',
    observationsLabel: 'NWAC Observations',
  },
  UAC: {
    centerName: 'Utah Avalanche Center',
    youtubeChannelId: 'UCUWI0rsRTgGKvqFVETvyOsA',
    youtubeUrl: 'https://www.youtube.com/channel/UCUWI0rsRTgGKvqFVETvyOsA',
    youtubeLabel: 'UAC Video Forecasts',
    observationsUrl: 'https://utahavalanchecenter.org/observations',
    observationsLabel: 'UAC Observations',
  },
  BTAC: {
    centerName: 'Bridger-Teton Avalanche Center',
    instagramHandle: '@btacavy',
    instagramUrl: 'https://www.instagram.com/btacavy/',
    youtubeChannelId: 'UCEAM7khCqEgULH3KFgLz28g',
    youtubeUrl: 'https://www.youtube.com/channel/UCEAM7khCqEgULH3KFgLz28g',
    youtubeLabel: 'BTAC Videos',
    observationsUrl: 'https://bridgertetonavalanchecenter.org/observations/',
    observationsLabel: 'BTAC Observations',
  },
  SAC: {
    centerName: 'Sierra Avalanche Center',
    instagramHandle: '@savycenter',
    instagramUrl: 'https://www.instagram.com/savycenter/',
    youtubeChannelId: 'UCHdjQ0tSzYzzN0k29NaZJbQ',
    youtubeUrl: 'https://www.youtube.com/channel/UCHdjQ0tSzYzzN0k29NaZJbQ',
    youtubeLabel: 'SAC Videos',
    observationsUrl: 'https://www.sierraavalanchecenter.org/observations',
    observationsLabel: 'SAC Observations',
  },
  GNFAC: {
    centerName: 'Gallatin National Forest Avalanche Center',
    instagramHandle: '@mtavalanche',
    instagramUrl: 'https://www.instagram.com/mtavalanche/',
    youtubeChannelId: 'UCl_ocmLbXbk2xrqNIel5sQw',
    youtubeUrl: 'https://www.youtube.com/channel/UCl_ocmLbXbk2xrqNIel5sQw',
    youtubeLabel: 'MTavalanche Videos',
    observationsUrl: 'https://www.mtavalanche.com/observations',
    observationsLabel: 'GNFAC Observations',
  },
};

const SOURCE_MEDIA_FALLBACK: Record<string, CenterMediaProfile> = {
  'avalanche-canada': {
    centerName: 'Avalanche Canada',
    youtubeChannelId: 'UC1d4dAP8f3X-p-4sATBptMw',
    youtubeUrl: 'https://www.youtube.com/channel/UC1d4dAP8f3X-p-4sATBptMw',
    youtubeLabel: 'Avalanche Canada Videos',
    observationsUrl: 'https://avalanche.ca/mountain-information-network/submissions',
    observationsLabel: 'MIN Field Reports',
  },
  'varsom-norway': {
    centerName: 'Varsom / NVE',
    observationsUrl: 'https://www.regobs.no/',
    observationsLabel: 'Regobs Avalanche Reports',
  },
  'slf-switzerland': {
    centerName: 'SLF Switzerland',
    observationsUrl: 'https://www.slf.ch/en/avalanche-bulletin-and-snow-situation.html',
    observationsLabel: 'SLF Snow & Observations',
  },
  'eaws-euregio': {
    centerName: 'EAWS Euregio',
    observationsUrl: 'https://avalanche.report/more/observations',
    observationsLabel: 'Euregio Observations',
  },
};

export function getCenterMedia(
  forecast: NormalizedForecast | null
): CenterMediaProfile | null {
  if (!forecast) return null;
  const key = forecast.centerId.trim().toUpperCase();
  if (CENTER_MEDIA_BY_ID[key]) {
    return CENTER_MEDIA_BY_ID[key];
  }
  const name = forecast.centerName.toLowerCase();
  if (name.includes('colorado')) return CENTER_MEDIA_BY_ID.CAIC;
  if (name.includes('northwest')) return CENTER_MEDIA_BY_ID.NWAC;
  if (name.includes('utah')) return CENTER_MEDIA_BY_ID.UAC;
  if (name.includes('bridger-teton')) return CENTER_MEDIA_BY_ID.BTAC;
  if (name.includes('sierra')) return CENTER_MEDIA_BY_ID.SAC;
  if (name.includes('gallatin')) return CENTER_MEDIA_BY_ID.GNFAC;
  return SOURCE_MEDIA_FALLBACK[forecast.source] ?? null;
}

export function getYoutubeUploadsEmbedUrl(channelId: string): string | null {
  if (!/^UC[a-zA-Z0-9_-]{20,}$/.test(channelId)) return null;
  const uploadsPlaylistId = 'UU' + channelId.slice(2);
  return `https://www.youtube.com/embed?listType=playlist&list=${encodeURIComponent(
    uploadsPlaylistId
  )}`;
}
