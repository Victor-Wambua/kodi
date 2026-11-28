import { addDays, nairobiDate } from '../../shared/time.ts';

/**
 * A small paybill statement for the demo, dated relative to `now`. It has one line for each thing the
 * import has to handle: an exact unit code, a code with a dash and lower case, a typo, a phone number
 * only, a payment after the lease ended, an unknown account and a receipt that is already recorded.
 * Receipt numbers, names and phone numbers are invented.
 */
export function sampleStatement(now: number, knownReceipt: string): string {
  const d = nairobiDate(now);
  const y = addDays(d, -1);
  const rows = [
    [
      'SKS1A2B3C01',
      `${y} 08:12:05`,
      'Pay Bill from 254700000102 - OTIENO DEMO',
      'Completed',
      '15000',
      '',
      'A102',
      '254700000102',
    ],
    [
      'SKS1A2B3C02',
      `${y} 09:40:31`,
      'Pay Bill from 254700000106 - MUTUA DEMO',
      'Completed',
      '4000',
      '',
      'a-106',
      '254700000106',
    ],
    [
      'SKS1A2B3C03',
      `${y} 11:03:12`,
      'Pay Bill from 254700000103 - ACHIENG DEMO',
      'Completed',
      '23000',
      '',
      'A1O3',
      '254700000103',
    ],
    [
      'SKS1A2B3C04',
      `${y} 13:27:44`,
      'Pay Bill from 254700000104 - KIPROP DEMO',
      'Completed',
      '23000',
      '',
      '',
      '254700000104',
    ],
    [
      'SKS1A2B3C05',
      `${d} 07:55:20`,
      'Pay Bill from 254700000201 - KAMAU DEMO',
      'Completed',
      '9000',
      '',
      'B201',
      '254700000201',
    ],
    [
      'SKS1A2B3C06',
      `${d} 08:31:09`,
      'Pay Bill from 254700000999 - SAMPLE SENDER',
      'Completed',
      '500',
      '',
      'ZZ99',
      '254700000999',
    ],
    [
      knownReceipt || 'SKS1A2B3C07',
      `${y} 10:00:00`,
      'Pay Bill from 254700000102 - OTIENO DEMO',
      'Completed',
      '15000',
      '',
      'A102',
      '254700000102',
    ],
    ['SKS1A2B3C08', `${d} 09:02:50`, 'Funds transfer to supplier', 'Completed', '', '1200', '', ''],
  ];
  const header =
    'Receipt No,Completion Time,Details,Transaction Status,Paid In,Withdrawn,A/C No,Phone';
  return [header, ...rows.map((r) => r.join(','))].join('\n') + '\n';
}
