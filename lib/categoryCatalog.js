const UNIVERSAL_CATEGORY_GROUPS = [
  {
    id: 'grocery',
    label: 'Grocery & Food',
    subcategories: [
      'Rice, Wheat, Sugar & Salt',
      'Cooking Oil, Ghee & Butter',
      'Dal, Pulses & Grains',
      'Spices & Masala',
      'Biscuits, Cookies & Chocolates',
      'Chips, Namkeen & Snacks',
      'Noodles & Pasta',
      'Tea & Coffee',
      'Soft Drinks, Juices & Water',
      'Breakfast Products',
      'Dairy Products',
      'Frozen Foods',
      'Papad, Pickles & Sauces'
    ]
  },
  {
    id: 'personal_care',
    label: 'Personal Care & Cosmetics',
    subcategories: [
      'Shampoo', 'Conditioner', 'Hair Oil', 'Face Wash', 'Soap',
      'Body Lotion', 'Perfumes', 'Deodorants', 'Sunscreen',
      'Makeup Products', 'Skin Care', 'Hair Care', 'Oral Care'
    ]
  },
  {
    id: 'home_household',
    label: 'Home & Household',
    subcategories: [
      'Cleaning Products', 'Detergents', 'Dishwash', 'Floor Cleaners',
      'Air Fresheners', 'Kitchen Accessories', 'Plastic Products',
      'Storage Containers', 'Home Appliances', 'Batteries', 'Lighting Products'
    ]
  },
  {
    id: 'electronics',
    label: 'Electronics',
    subcategories: [
      'Mobile Accessories', 'Chargers', 'USB Cables', 'Earphones',
      'Headphones', 'Speakers', 'Computer Accessories', 'Keyboards',
      'Mouse', 'Power Banks', 'Smart Watches', 'Electronic Gadgets'
    ]
  },
  {
    id: 'gym_fitness',
    label: 'Gym & Fitness',
    subcategories: [
      'Whey Protein', 'Plant Protein', 'Creatine', 'Sports Nutrition',
      'Protein Bars', 'Energy Bars', 'Multivitamins', 'Fitness Accessories',
      'Gym Gloves', 'Wrist Wraps', 'Resistance Bands', 'Dumbbells',
      'Shakers', 'Gym Bottles', 'Fitness Clothing', 'Yoga Mats', 'Foam Rollers'
    ]
  },
  {
    id: 'sports',
    label: 'Sports Products',
    subcategories: [
      'Cricket Accessories', 'Football Accessories', 'Badminton Accessories',
      'Sports Shoes', 'Sports Clothing', 'Fitness Equipment', 'Sports Bags'
    ]
  },
  {
    id: 'stationery',
    label: 'Stationery & Office',
    subcategories: [
      'Pens', 'Pencils', 'Notebooks', 'Registers', 'Files',
      'Paper', 'Office Supplies', 'Art Supplies', 'School Supplies'
    ]
  },
  {
    id: 'baby_kids',
    label: 'Baby & Kids',
    subcategories: ['Baby Care', 'Baby Food', 'Baby Accessories', 'Toys', 'Kids Products']
  },
  {
    id: 'hardware',
    label: 'Hardware & Tools',
    subcategories: [
      'Hand Tools', 'Electrical Accessories', 'Plumbing Products',
      'Paint Accessories', 'Fasteners', 'Household Repair Products'
    ]
  },
  {
    id: 'pet',
    label: 'Pet Products',
    subcategories: ['Dog Food', 'Cat Food', 'Pet Accessories', 'Pet Care']
  },
  {
    id: 'clothing',
    label: 'Clothing & Accessories',
    subcategories: ['T-Shirts', 'Shirts', 'Track Pants', 'Socks', 'Shoes', 'Bags', 'Belts', 'Wallets']
  },
  {
    id: 'other_retail',
    label: 'Other Retail Products',
    subcategories: [
      'Gift Items', 'Festival Products', 'Travel Accessories',
      'Automobile Accessories', 'Kitchen Appliances', 'General Merchandise'
    ]
  }
];

function classifyCategoryAndSub(rawText = '', sourceHint = '') {
  const t = `${rawText} ${sourceHint}`.toLowerCase();

  // Gym & Fitness / Supplements priority checks
  if (/whey/.test(t)) return { category: 'Gym & Fitness', subcategory: 'Whey Protein' };
  if (/plant\s*protein|vegan\s*protein|pea\s*protein|soy\s*protein/.test(t)) {
    return { category: 'Gym & Fitness', subcategory: 'Plant Protein' };
  }
  if (/creatine/.test(t)) return { category: 'Gym & Fitness', subcategory: 'Creatine' };
  if (/protein\s*bar|whey\s*bar/.test(t)) return { category: 'Gym & Fitness', subcategory: 'Protein Bars' };
  if (/energy\s*bar|nutrition\s*bar/.test(t)) return { category: 'Gym & Fitness', subcategory: 'Energy Bars' };
  if (/multivitamin|vitamin|omega|fish oil|zinc|magnesium/.test(t)) {
    return { category: 'Gym & Fitness', subcategory: 'Multivitamins' };
  }
  if (/shaker/.test(t)) return { category: 'Gym & Fitness', subcategory: 'Shakers' };
  if (/dumbbell|kettlebell|resistance band|yoga mat|foam roller|gym glove|wrist wrap|pre.?workout|bcaa|glutamine|mass gainer|sports nutrition|dietary supplement/.test(t)) {
    if (/yoga mat/.test(t)) return { category: 'Gym & Fitness', subcategory: 'Yoga Mats' };
    if (/foam roller/.test(t)) return { category: 'Gym & Fitness', subcategory: 'Foam Rollers' };
    if (/dumbbell/.test(t)) return { category: 'Gym & Fitness', subcategory: 'Dumbbells' };
    if (/resistance/.test(t)) return { category: 'Gym & Fitness', subcategory: 'Resistance Bands' };
    if (/glove/.test(t)) return { category: 'Gym & Fitness', subcategory: 'Gym Gloves' };
    return { category: 'Gym & Fitness', subcategory: 'Sports Nutrition' };
  }
  if (sourceHint === 'nih_dsld') {
    return { category: 'Gym & Fitness', subcategory: 'Sports Nutrition' };
  }

  // Pet Products
  if (sourceHint === 'openpetfoodfacts' || /dog food|cat food|pet food|puppy|kitten|pet care/.test(t)) {
    if (/cat|kitten/.test(t)) return { category: 'Pet Products', subcategory: 'Cat Food' };
    if (/dog|puppy/.test(t)) return { category: 'Pet Products', subcategory: 'Dog Food' };
    return { category: 'Pet Products', subcategory: 'Pet Care' };
  }

  // Personal Care & Cosmetics
  if (sourceHint === 'openbeautyfacts' || /shampoo|conditioner|hair oil|face wash|soap|lotion|perfume|deodorant|sunscreen|makeup|lipstick|cosmetic|toothpaste|oral care|skin care/.test(t)) {
    if (/shampoo/.test(t)) return { category: 'Personal Care & Cosmetics', subcategory: 'Shampoo' };
    if (/conditioner/.test(t)) return { category: 'Personal Care & Cosmetics', subcategory: 'Conditioner' };
    if (/hair oil/.test(t)) return { category: 'Personal Care & Cosmetics', subcategory: 'Hair Oil' };
    if (/face wash|cleanser/.test(t)) return { category: 'Personal Care & Cosmetics', subcategory: 'Face Wash' };
    if (/soap|body wash/.test(t)) return { category: 'Personal Care & Cosmetics', subcategory: 'Soap' };
    if (/lotion|cream|moistur/.test(t)) return { category: 'Personal Care & Cosmetics', subcategory: 'Skin Care' };
    if (/toothpaste|tooth|mouthwash/.test(t)) return { category: 'Personal Care & Cosmetics', subcategory: 'Oral Care' };
    if (/perfume|fragrance/.test(t)) return { category: 'Personal Care & Cosmetics', subcategory: 'Perfumes' };
    if (/deodorant/.test(t)) return { category: 'Personal Care & Cosmetics', subcategory: 'Deodorants' };
    if (/sunscreen|spf/.test(t)) return { category: 'Personal Care & Cosmetics', subcategory: 'Sunscreen' };
    return { category: 'Personal Care & Cosmetics', subcategory: 'Skin Care' };
  }

  // Electronics
  if (/charger|usb|earphone|headphone|speaker|keyboard|mouse|power bank|smart watch|cable|bluetooth|electronic/.test(t)) {
    if (/charger/.test(t)) return { category: 'Electronics', subcategory: 'Chargers' };
    if (/usb|cable/.test(t)) return { category: 'Electronics', subcategory: 'USB Cables' };
    if (/earphone|earbud/.test(t)) return { category: 'Electronics', subcategory: 'Earphones' };
    if (/headphone/.test(t)) return { category: 'Electronics', subcategory: 'Headphones' };
    if (/power bank/.test(t)) return { category: 'Electronics', subcategory: 'Power Banks' };
    if (/keyboard/.test(t)) return { category: 'Electronics', subcategory: 'Keyboards' };
    if (/mouse/.test(t)) return { category: 'Electronics', subcategory: 'Mouse' };
    return { category: 'Electronics', subcategory: 'Electronic Gadgets' };
  }

  // Baby & Kids
  if (/diaper|baby food|baby|infant|toy/.test(t)) {
    if (/baby food|cerelac|formula/.test(t)) return { category: 'Baby & Kids', subcategory: 'Baby Food' };
    if (/toy/.test(t)) return { category: 'Baby & Kids', subcategory: 'Toys' };
    return { category: 'Baby & Kids', subcategory: 'Baby Care' };
  }

  // Stationery & Office
  if (/pen\b|pencil|notebook|register|stationery|paper|file|art supply/.test(t)) {
    return { category: 'Stationery & Office', subcategory: 'Office Supplies' };
  }

  // Home & Household
  if (/detergent|dishwash|cleaner|bleach|battery|batteries|bulb|lighting|air freshener|container|plastic|kitchen/.test(t)) {
    if (/detergent|laundry/.test(t)) return { category: 'Home & Household', subcategory: 'Detergents' };
    if (/dish/.test(t)) return { category: 'Home & Household', subcategory: 'Dishwash' };
    if (/floor/.test(t)) return { category: 'Home & Household', subcategory: 'Floor Cleaners' };
    if (/battery|batteries/.test(t)) return { category: 'Home & Household', subcategory: 'Batteries' };
    if (/bulb|led|lamp/.test(t)) return { category: 'Home & Household', subcategory: 'Lighting Products' };
    return { category: 'Home & Household', subcategory: 'Cleaning Products' };
  }

  // Grocery & Food subtypes
  if (/milk|dairy|butter|cheese|paneer|yogurt|curd|ghee/.test(t)) {
    if (/ghee|butter|oil/.test(t)) return { category: 'Grocery & Food', subcategory: 'Cooking Oil, Ghee & Butter' };
    return { category: 'Grocery & Food', subcategory: 'Dairy Products' };
  }
  if (/oil|sunflower|mustard oil|olive oil/.test(t)) return { category: 'Grocery & Food', subcategory: 'Cooking Oil, Ghee & Butter' };
  if (/noodle|pasta|macaroni|vermicelli/.test(t)) return { category: 'Grocery & Food', subcategory: 'Noodles & Pasta' };
  if (/biscuit|cookie|chocolate|candy|wafer/.test(t)) return { category: 'Grocery & Food', subcategory: 'Biscuits, Cookies & Chocolates' };
  if (/snack|chip|crisp|namkeen|bhujia/.test(t)) return { category: 'Grocery & Food', subcategory: 'Chips, Namkeen & Snacks' };
  if (/tea|coffee/.test(t)) return { category: 'Grocery & Food', subcategory: 'Tea & Coffee' };
  if (/beverage|drink|juice|soda|cola|water/.test(t)) return { category: 'Grocery & Food', subcategory: 'Soft Drinks, Juices & Water' };
  if (/spice|masala|turmeric|chilli|pepper/.test(t)) return { category: 'Grocery & Food', subcategory: 'Spices & Masala' };
  if (/pickle|sauce|ketchup|papad|chutney|jam/.test(t)) return { category: 'Grocery & Food', subcategory: 'Papad, Pickles & Sauces' };
  if (/rice|wheat|atta|sugar|salt/.test(t)) return { category: 'Grocery & Food', subcategory: 'Rice, Wheat, Sugar & Salt' };
  if (/dal|lentil|pulse|grain|oats|poha|cereal/.test(t)) return { category: 'Grocery & Food', subcategory: 'Dal, Pulses & Grains' };
  if (/frozen|ice cream/.test(t)) return { category: 'Grocery & Food', subcategory: 'Frozen Foods' };

  if (sourceHint === 'openproductsfacts') {
    return { category: 'Other Retail Products', subcategory: 'General Merchandise' };
  }
  if (sourceHint === 'openfoodfacts') {
    return { category: 'Grocery & Food', subcategory: 'Breakfast Products' };
  }

  return { category: 'Other Retail Products', subcategory: 'General Merchandise' };
}

module.exports = {
  UNIVERSAL_CATEGORY_GROUPS,
  classifyCategoryAndSub
};
