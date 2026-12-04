const ALL_TYPESCRIPT_SPECS = /\.spec\.ts$/;

export function getFirebaseTestMatch({ includeAllSpecs = false } = {}) {
  return includeAllSpecs
    ? ALL_TYPESCRIPT_SPECS
    : /(^|\/)(firebase|public-catalog|member-invite|purchase-ux2|purchase-ticket-flow|functions|smoke|responsive|theme|pricing-strategy|admin-areas|stock-point-dialog|mobile-nav|point-cuts-ux)\.spec\.ts$/;
}

export function getFoundationTestMatch({ includeAllSpecs = false } = {}) {
  return includeAllSpecs
    ? ALL_TYPESCRIPT_SPECS
    : /(^|\/)(firebase|public-catalog|member-invite|purchase-ux2|functions|smoke|stock-point-dialog)\.spec\.ts$/;
}
