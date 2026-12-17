-- Admins can switch the four-eyes rule per tenant (for example off while trialling on a TEST pod); every change is audited by the caller.
grant update (require_four_eyes) on dw.tenant_settings to datawiz_app;
