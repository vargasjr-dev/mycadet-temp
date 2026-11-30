/** Types for the Google People API (Contacts). */

import { z } from "zod";

const personNameSchema = z.looseObject({
  displayName: z.string().optional(),
  givenName: z.string().optional(),
  familyName: z.string().optional(),
});
export type PersonName = z.infer<typeof personNameSchema>;

const personEmailSchema = z.looseObject({
  value: z.string().optional(),
  type: z.string().optional(),
});
export type PersonEmail = z.infer<typeof personEmailSchema>;

const personPhoneSchema = z.looseObject({
  value: z.string().optional(),
  type: z.string().optional(),
});
export type PersonPhone = z.infer<typeof personPhoneSchema>;

const personOrganizationSchema = z.looseObject({
  name: z.string().optional(),
  title: z.string().optional(),
});
export type PersonOrganization = z.infer<typeof personOrganizationSchema>;

const personSchema = z.looseObject({
  resourceName: z.string(),
  names: z.array(personNameSchema).optional(),
  emailAddresses: z.array(personEmailSchema).optional(),
  phoneNumbers: z.array(personPhoneSchema).optional(),
  organizations: z.array(personOrganizationSchema).optional(),
});
export type Person = z.infer<typeof personSchema>;

export const peopleConnectionsResponseSchema = z.looseObject({
  connections: z.array(personSchema).optional(),
  nextPageToken: z.string().optional(),
  totalPeople: z.number().optional(),
  totalItems: z.number().optional(),
});
export type PeopleConnectionsResponse = z.infer<
  typeof peopleConnectionsResponseSchema
>;

export const peopleSearchResponseSchema = z.looseObject({
  results: z.array(z.looseObject({ person: personSchema })).optional(),
});
export type PeopleSearchResponse = z.infer<typeof peopleSearchResponseSchema>;
