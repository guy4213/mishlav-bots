-- The lecturers' names with their vowels (ניקוד), so the bot says them right: "אפי נדיב" is Effi, not Affi
-- (Guy, 30.11). The bot reads the names from the catalogue as written here; the dashboard's "ימי עיון" tab shows
-- and edits them the same way (a name typed later without vowels is said as the model guesses).
-- Only the vowel points are added: the letters stay the same.

update study_days s
   set lecturers = (
     select array_agg(
              replace(replace(replace(replace(replace(replace(replace(replace(t.x,
                'מיקי בן דב', 'מִיקִי בֶּן דֹּב'),
                'אפי נדיב', 'אֶפִי נָדִיב'),
                'בועז גבאי', 'בּוֹעַז גַּבַּאי'),
                'אהרון ויזל', 'אַהֲרוֹן וִיזֶל'),
                'שי עופרי', 'שַׁי עוֹפְרִי'),
                'דנה להב', 'דָּנָה לַהַב'),
                'הילה אהרוני', 'הִילָה אַהֲרוֹנִי'),
                'אורנה צח', 'אוֹרְנָה צַח')
              order by t.o)
       from unnest(s.lecturers) with ordinality as t(x, o)
   )
 where s.lecturers is not null and cardinality(s.lecturers) > 0;
