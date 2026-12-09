import type { StudioProfile } from './types.js';

export const EVENT_TYPES = [
  'Wedding Ceremony',
  'Pre-Wedding Shoot',
  'Engagement & Ring Ceremony',
  'Reception & Sangeet',
  'Birthday & Milestone Celebration',
  'Baby Shower & Toddler Shoot',
  'Maternity Session',
  'Outdoor & Destination Portrait',
  'Corporate & Commercial Event',
  'Housewarming / Traditional Function',
  'Other Event'
];

export const EMPTY_STUDIO_PROFILE: StudioProfile = {
  businessName: '',
  tagline: '',
  phone: '',
  whatsapp: '',
  email: '',
  website: '',
  address: '',
  gstin: '',
  termsAndConditions: [],
  logoDataUrl: undefined,
  signatureDataUrl: undefined,
  defaultServices: []
};
