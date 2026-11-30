// All visible texts live here. To add Arabic later: copy the "en" block,
// rename it to "ar", translate, and add "ar" to LANGS below.
// (Arabic is right-to-left; layout.js already switches dir="rtl" for "ar".)

export const LANGS = ["sv", "en"];
export const DEFAULT_LANG = "sv";

export function pickLang(value) {
  return LANGS.includes(value) ? value : DEFAULT_LANG;
}

export const dict = {
  sv: {
    langName: "Svenska",
    offerTitle: "20 % rabatt på ditt nästa besök",
    offerSub: "+ gratis klippning efter 5 besök!",
    firstName: "Förnamn",
    firstNamePh: "t.ex. Ali",
    phone: "Mobilnummer",
    phonePh: "+46 70 123 45 67",
    consent:
      "Jag godkänner att få SMS med erbjudanden och mitt stämpelkort. Jag kan avregistrera mig när som helst genom att svara STOP.",
    submit: "Aktivera kortet",
    sending: "Aktiverar…",
    success: "Klart! Kolla dina SMS – din rabattkod och ditt kort är på väg.",
    openCard: "Öppna mitt kort",
    errName: "Skriv ditt förnamn.",
    errPhone: "Ogiltigt nummer. Använd t.ex. +46701234567.",
    errConsent: "Du måste godkänna SMS för att aktivera kortet.",
    errExists: "Det här numret är redan registrerat. Länken till ditt kort finns i ditt SMS.",
    errGeneric: "Något gick fel. Försök igen.",
    privacy: "Vi delar aldrig ditt nummer. Dina uppgifter används endast för lojalitetsprogrammet.",
    cardHello: "Hej",
    cardOf: "av",
    cardStamps: "stämplar",
    cardLeft: (n) => `${n} besök kvar till en gratis klippning`,
    cardFree: "Grattis! Din nästa klippning är gratis – visa detta kort.",
    cardCode: "Din rabattkod",
    cardNotFound: "Kortet hittades inte.",
    smsWelcome: (name, salon, url) =>
      `Hej ${name}! Välkommen till ${salon}. Din kod: VIP20 ger 20% rabatt på nästa besök. Följ dina stämplar: ${url}`,
    smsVisit: (name, points, url) =>
      `Tack för besöket ${name}! Du har nu ${points}/5 stämplar. ${5 - points} kvar till gratis klippning. ${url}`,
    smsFree: (name, url) =>
      `Grattis ${name}! Du har samlat 5/5 stämplar – din nästa klippning är GRATIS. ${url}`,
    stopFooter: "Avregistrera: STOP",
  },
  en: {
    langName: "English",
    offerTitle: "20% off your next visit",
    offerSub: "+ a free haircut after 5 visits!",
    firstName: "First name",
    firstNamePh: "e.g. Ali",
    phone: "Mobile number",
    phonePh: "+46 70 123 45 67",
    consent:
      "I agree to receive SMS with offers and my stamp card. I can unsubscribe at any time by replying STOP.",
    submit: "Activate card",
    sending: "Activating…",
    success: "Done! Check your SMS – your discount code and card are on the way.",
    openCard: "Open my card",
    errName: "Please enter your first name.",
    errPhone: "Invalid number. Use e.g. +46701234567.",
    errConsent: "You must accept SMS to activate the card.",
    errExists: "This number is already registered. Your card link is in your SMS.",
    errGeneric: "Something went wrong. Please try again.",
    privacy: "We never share your number. Your data is only used for the loyalty program.",
    cardHello: "Hi",
    cardOf: "of",
    cardStamps: "stamps",
    cardLeft: (n) => `${n} ${n === 1 ? "visit" : "visits"} left until a free haircut`,
    cardFree: "Congratulations! Your next haircut is free – show this card.",
    cardCode: "Your discount code",
    cardNotFound: "Card not found.",
    smsWelcome: (name, salon, url) =>
      `Hi ${name}! Welcome to ${salon}. Your code VIP20 gives 20% off your next visit. Track your stamps: ${url}`,
    smsVisit: (name, points, url) =>
      `Thanks for visiting ${name}! You now have ${points}/5 stamps. ${5 - points} left until a free haircut. ${url}`,
    smsFree: (name, url) =>
      `Congrats ${name}! You've collected 5/5 stamps – your next haircut is FREE. ${url}`,
    stopFooter: "Avregistrera: STOP",
  },
};

export function t(lang) {
  return dict[pickLang(lang)];
}
