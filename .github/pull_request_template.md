## What and why

## Checklist
- [ ] `npm run verify` passes locally
- [ ] No secrets, phone numbers or `auth/` files in the diff
- [ ] Infra changes: the Terraform plan comment looks right
- [ ] VM changes (`infra/vm/`): follow "Rules for anything that runs on the VM" in `infra/README.md`; after the apply, rebooted once and the bot came back
