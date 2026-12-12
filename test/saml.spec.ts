import { deflateRawSync } from 'node:zlib';
import * as samlify from 'samlify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminWithToken, Browser, type Infra, person, startId, startInfra, type TestId } from './helpers';

samlify.setSchemaValidator({ validate: async () => 'skipped' });

let infra: Infra;
let t: TestId;
let admin: Awaited<ReturnType<typeof adminWithToken>>;

const SP = 'https://wiki.example/saml/metadata';
const ACS = 'https://wiki.example/saml/acs';

beforeAll(async () => {
  infra = await startInfra();
  t = await startId(infra);
  admin = await adminWithToken(t);
}, 60_000);
afterAll(async () => {
  await t?.stop();
  await infra?.drop();
});

const authnRequest = (id: string) =>
  `<samlp:AuthnRequest xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${id}" Version="2.0" IssueInstant="${new Date().toISOString()}" AssertionConsumerServiceURL="${ACS}" ProtocolBinding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST"><saml:Issuer>${SP}</saml:Issuer></samlp:AuthnRequest>`;

const inflated = (xml: string) => deflateRawSync(Buffer.from(xml)).toString('base64');

describe('SAML identity provider', () => {
  it('publishes its metadata: entity id, SSO and SLO endpoints, signing certificate', async () => {
    const res = await fetch(`${t.url}/saml/metadata`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/samlmetadata+xml');
    const xml = await res.text();
    expect(xml).toContain(`entityID="${t.url}/saml/metadata"`);
    expect(xml).toContain(`${t.url}/saml/sso`);
    expect(xml).toContain(`${t.url}/saml/slo`);
    expect(xml).toContain('X509Certificate');
    expect(xml).not.toContain('PRIVATE KEY');
  });

  it('registers a service provider by entity id and ACS URL, or by metadata; refuses a duplicate', async () => {
    const made = await t.call<{ id: string; entityId: string; acsUrl: string }>(
      admin.token,
      'POST',
      '/api/saml/clients',
      { name: 'Wiki', entityId: SP, acsUrl: ACS },
    );
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ entityId: SP, acsUrl: ACS });
    expect(
      (await t.call(admin.token, 'POST', '/api/saml/clients', { name: 'Wiki 2', entityId: SP, acsUrl: ACS }))
        .status,
    ).toBe(409);
    expect((await t.call(admin.token, 'POST', '/api/saml/clients', { name: 'No fields' })).status).toBe(400);
    expect(
      (await t.call(admin.token, 'POST', '/api/saml/clients', { name: 'Bad', metadataXml: '<nope/>' }))
        .status,
    ).toBe(400);
    const sp = samlify.ServiceProvider({
      entityID: 'https://crm.example/meta',
      assertionConsumerService: [
        { Binding: samlify.Constants.namespace.binding.post, Location: 'https://crm.example/acs' },
      ],
    });
    const viaMeta = await t.call<{ entityId: string; acsUrl: string }>(
      admin.token,
      'POST',
      '/api/saml/clients',
      { name: 'CRM', metadataXml: sp.getMetadata() },
    );
    expect(viaMeta.body).toMatchObject({
      entityId: 'https://crm.example/meta',
      acsUrl: 'https://crm.example/acs',
    });
    expect((await t.get<unknown[]>(admin.token, '/api/saml/clients')).body).toHaveLength(2);
  });

  it('single sign-on: a signed-in person gets a signed assertion the service provider accepts', async () => {
    const p = await person(t, 'Sam Saml', 'sam.saml@acme.example');
    const b = new Browser(t);
    await b.signInWithPasskey(p.soft);
    const request = authnRequest('_req1');
    const res = await b.fetch(
      `${t.url}/saml/sso?${new URLSearchParams({ SAMLRequest: inflated(request), RelayState: 'back-to-wiki' })}`,
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(`action="${ACS}"`);
    const response = /name="SAMLResponse" value="([^"]+)"/.exec(html)?.[1] as string;
    expect(/name="RelayState" value="([^"]+)"/.exec(html)?.[1]).toBe('back-to-wiki');

    // The service provider checks the signature against the metadata of ID, and reads the person.
    const idp = samlify.IdentityProvider({ metadata: await (await fetch(`${t.url}/saml/metadata`)).text() });
    const sp = samlify.ServiceProvider({
      entityID: SP,
      authnRequestsSigned: false,
      wantAssertionsSigned: true,
      assertionConsumerService: [{ Binding: samlify.Constants.namespace.binding.post, Location: ACS }],
    });
    const parsed = await sp.parseLoginResponse(idp, 'post', { body: { SAMLResponse: response } });
    expect(parsed.extract.nameID).toBe('sam.saml@acme.example');
    expect(parsed.extract.attributes).toMatchObject({ email: 'sam.saml@acme.example', name: 'Sam Saml' });
    expect((parsed.extract.response as { inResponseTo: string }).inResponseTo).toBe('_req1');
    // A tampered assertion does not verify.
    const tampered = Buffer.from(
      Buffer.from(response, 'base64').toString().replace('sam.saml@acme.example', 'root@acme.example'),
    ).toString('base64');
    await expect(sp.parseLoginResponse(idp, 'post', { body: { SAMLResponse: tampered } })).rejects.toThrow();
  });

  it('without a session it goes to the sign-in page and comes back (HTTP-POST binding too)', async () => {
    const b = new Browser(t);
    const redirect = await b.fetch(
      `${t.url}/saml/sso?${new URLSearchParams({ SAMLRequest: inflated(authnRequest('_req2')) })}`,
    );
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get('location')).toContain('/sign-in?returnTo=%2Fsaml%2Fsso');
    const post = await b.fetch(`${t.url}/saml/sso`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        SAMLRequest: Buffer.from(authnRequest('_req3')).toString('base64'),
        RelayState: 'r',
      }),
    });
    expect(post.status).toBe(303);
    expect(post.headers.get('location')).toMatch(/^\/saml\/sso\?resume=/);
    const p = await person(t, 'Pat Post', 'pat.post@acme.example');
    await b.signInWithPasskey(p.soft);
    const back = await b.fetch(`${t.url}${post.headers.get('location')}`);
    expect(back.status).toBe(200);
    expect(await back.text()).toContain('SAMLResponse');
  });

  it('refuses an unknown service provider and a disabled person', async () => {
    const p = await person(t, 'Unknown Sp', 'unknown.sp@acme.example');
    const b = new Browser(t);
    await b.signInWithPasskey(p.soft);
    const stranger = authnRequest('_x').replace(SP, 'https://evil.example/meta');
    expect(
      (await b.fetch(`${t.url}/saml/sso?${new URLSearchParams({ SAMLRequest: inflated(stranger) })}`)).status,
    ).toBe(400);
    await t.call(admin.token, 'POST', `/api/users/${p.user.id}/disable`);
    const after = await b.fetch(
      `${t.url}/saml/sso?${new URLSearchParams({ SAMLRequest: inflated(authnRequest('_y')) })}`,
    );
    expect(after.status).toBe(302); // no live session any more: back to the sign-in page
  });

  it('single logout ends the ID session', async () => {
    const p = await person(t, 'Slo Saml', 'slo.saml@acme.example');
    const b = new Browser(t);
    const tok = await b.signInWithPasskey(p.soft);
    expect((await t.get(tok.body.access_token, '/api/me')).status).toBe(200);
    const out = await b.fetch(`${t.url}/saml/slo`);
    expect(out.status).toBe(200);
    expect((await t.get(tok.body.access_token, '/api/me')).status).toBe(401);
    const again = await b.fetch(
      `${t.url}/saml/sso?${new URLSearchParams({ SAMLRequest: inflated(authnRequest('_z')) })}`,
    );
    expect(again.status).toBe(302);
  });

  it('removes a service provider', async () => {
    const list = await t.get<Array<{ id: string }>>(admin.token, '/api/saml/clients');
    expect((await t.call(admin.token, 'DELETE', `/api/saml/clients/${list.body[0].id}`)).status).toBe(204);
    expect((await t.get<unknown[]>(admin.token, '/api/saml/clients')).body).toHaveLength(1);
  });
});
