(() => {
  const subjectSets = Object.freeze({
    '10': Object.freeze([
      'English', 'Filipino', 'Mathematics', 'Science', 'Araling Panlipunan',
      'Edukasyon sa Pagpapakatao', 'Music', 'Art', 'Physical Education (PE)',
      'Health', 'Technology and Livelihood Education (TLE)'
    ]),
    '11': Object.freeze([
      'Oral Communication', 'Reading and Writing',
      'Komunikasyon at Pananaliksik sa Wika at Kulturang Filipino',
      'Pagbasa at Pagsusuri ng Iba’t Ibang Teksto Tungo sa Pananaliksik',
      '21st Century Literature from the Philippines and the World',
      'Contemporary Philippine Arts from the Regions', 'Media and Information Literacy',
      'General Mathematics', 'Statistics and Probability', 'Earth and Life Science',
      'Physical Science', 'Physical Education and Health',
      'Personal Development / Pansariling Kaunlaran',
      'Understanding Culture, Society, and Politics'
    ]),
    '12': Object.freeze([
      'Oral Communication', 'Reading and Writing',
      '21st Century Literature from the Philippines and the World',
      'Contemporary Philippine Arts from the Regions', 'Media and Information Literacy',
      'Statistics and Probability', 'Earth and Life Science', 'Physical Science',
      'Introduction to Philosophy of the Human Person', 'Personal Development',
      'Understanding Culture, Society, and Politics'
    ])
  });

  function gradeNumberFrom(value) {
    if (typeof value !== 'string') return null;
    const match = value.trim().match(/^(?:grade\s*|g\s*)?(10|11|12)(?:st|nd|th)?$/i);
    return match ? match[1] : null;
  }

  function normalizeSubject(value) {
    if (typeof value !== 'string') return '';
    const normalized = value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase();
    const aliases = new Map([
      ['pe', 'physical education'], ['physical education (pe)', 'physical education'],
      ['tle', 'technology and livelihood education'],
      ['technology and livelihood education (tle)', 'technology and livelihood education'],
      ['health education', 'health']
    ]);
    return aliases.get(normalized) || normalized;
  }

  function missingSubjects(grade, existingNames = []) {
    const names = subjectSets[String(grade)];
    if (!names) return [];
    const existing = new Set(existingNames.map(normalizeSubject).filter(Boolean));
    return names.filter((name) => !existing.has(normalizeSubject(name)));
  }

  const api = Object.freeze({ subjectSets, gradeNumberFrom, missingSubjects });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else globalThis.TransfereeSubjectStarters = api;
})();
