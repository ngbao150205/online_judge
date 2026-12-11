import React, { useEffect, useMemo, useState } from 'react';
import {
  Trophy,
  Star,
  Medal,
  Award,
  Search,
  Loader2,
  AlertCircle
} from 'lucide-react';

import { useLanguage } from '../context/LanguageContext';
import api from '../services/api';


export interface UserRank {

  id: string;

  name: string;

  username: string;

  avatar?: string | null;

  successfulSubmissions: number;

  totalSubmissions: number;

  accuracy: number;

}



export const Leaderboard: React.FC = () => {

  const { t } = useLanguage();


  const [users,setUsers] =
    useState<UserRank[]>([]);


  const [loading,setLoading] =
    useState(true);


  const [error,setError] =
    useState<string | null>(null);


  const [searchTerm,setSearchTerm] =
    useState('');



  useEffect(()=>{

    const fetchLeaderboard = async()=>{

      try {

        setLoading(true);

        const response =
          await api.get('/leaderboard');


        setUsers(
          response.data.data || []
        );


      }
      catch(err){

        console.error(
          'Leaderboard error:',
          err
        );


        setError(
          'Không thể tải bảng xếp hạng'
        );

      }
      finally{

        setLoading(false);

      }

    };


    fetchLeaderboard();


  },[]);



  const sortedUsers =
    useMemo(()=>{

      return [...users].sort(
        (a,b)=>
          b.successfulSubmissions -
          a.successfulSubmissions
      );

    },[users]);



  const filteredUsers =
    useMemo(()=>{

      return sortedUsers.filter(user=>{

        const keyword =
          searchTerm.toLowerCase();


        return (

          user.name
            .toLowerCase()
            .includes(keyword)

          ||

          user.username
            .toLowerCase()
            .includes(keyword)

        );

      });


    },[
      sortedUsers,
      searchTerm
    ]);



  const top1 = sortedUsers[0];
  const top2 = sortedUsers[1];
  const top3 = sortedUsers[2];



  if(loading){

    return (

      <div className="flex flex-col items-center justify-center gap-3 py-20 text-slate-500 dark:text-[#A8B5C5]">

        <Loader2
          className="h-8 w-8 animate-spin text-[#165B72] dark:text-[#65B6C6]"
        />

        <span className="text-xs font-bold">

          {t(
            'Đang tải bảng xếp hạng...',
            'Loading leaderboard...'
          )}

        </span>

      </div>

    );

  }



  if(error){

    return (

      <div role="alert" className="mx-auto mt-10 flex max-w-md gap-3 rounded-xl border border-rose-500/30 bg-rose-500/10 p-5 text-rose-800 dark:border-rose-400/40 dark:text-rose-200">

        <AlertCircle/>

        <span>
          {error}
        </span>


      </div>

    );

  }



  const renderAvatar = (
    user:UserRank,
    size='w-16 h-16'
  )=>{


    return user.avatar ? (

      <img
        src={user.avatar}
        alt={user.name}
        className={`
          ${size}
          rounded-full
          object-cover
        `}
      />

    ) : (

      <div
        className={`
          ${size}
          rounded-full
          border border-[#165B72]/20
          bg-[#165B72]/5
          text-[#165B72]
          dark:border-[#3A6676]/40
          dark:bg-[#165B72]/15
          dark:text-[#D6E8EE]
          flex
          items-center
          justify-center
          font-black
        `}
      >

        {
          user.name
          .charAt(0)
          .toUpperCase()
        }

      </div>

    );

  };



  const PodiumCard = ({
    user,
    rank
  }:{
    user?:UserRank;
    rank:number;
  })=>{


    if(!user)
      return null;


    return (

      <div
        className={`relative flex flex-col items-center rounded-xl border bg-white p-5 text-center shadow-2xs transition-colors dark:bg-[#101A2A] ${rank === 1 ? 'border-amber-500/45 dark:border-amber-400/40' : 'border-[#165B72]/20 dark:border-[#3A6676]/40'}`}
      >

        <div className={`absolute -top-3 rounded-full border px-3 py-1 text-[10px] font-black ${rank === 1 ? 'border-amber-500/35 bg-amber-500/15 text-amber-900 dark:border-amber-400/40 dark:bg-amber-400/15 dark:text-amber-200' : 'border-[#165B72]/20 bg-[#165B72]/5 text-[#165B72] dark:border-[#3A6676]/40 dark:bg-[#165B72]/12 dark:text-[#D6E8EE]'}`}>

          {
            rank===1
            ?
            '🏆 Champion'
            :
            `#${rank}`
          }

        </div>


        {
          renderAvatar(
            user,
            rank===1
            ?
            'w-20 h-20'
            :
            'w-16 h-16'
          )
        }


        <h3 className="mt-3 text-sm font-black text-slate-900 dark:text-[#F1F5F9]">

          {user.name}

        </h3>


        <p className="text-xs text-slate-500 dark:text-[#A8B5C5]">
          @{user.username}
        </p>


        <div className="mt-3 flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/15 px-3 py-1 font-black text-emerald-800 dark:border-emerald-400/40 dark:bg-emerald-400/15 dark:text-emerald-200">

          <Star
            className="
            w-4
            h-4
            fill-amber-500
            "
          />

          {user.successfulSubmissions}

        </div>


      </div>

    );

  };



  return (

    <div className="min-h-screen w-full bg-[#F5F9FA] px-4 py-6 font-sans text-slate-900 transition-colors duration-200 dark:bg-[#0B1220] dark:text-[#F1F5F9] sm:px-6">
      <div className="mx-auto max-w-6xl space-y-6">


      <div className="text-center">

        <div className="inline-flex items-center gap-2 rounded-full border border-amber-500/35 bg-amber-500/15 px-3 py-1 text-xs font-bold text-amber-900 dark:border-amber-400/40 dark:bg-amber-400/15 dark:text-amber-200">

          <Trophy className="w-4 h-4"/>

          {t(
            'Bảng Xếp Hạng Học Viên',
            'Student Leaderboard'
          )}

        </div>


        <h1 className="mt-3 text-3xl font-black text-slate-900 dark:text-[#F1F5F9]">

          {t(
            'Vinh Danh Cao Thủ',
            'Honor Roll'
          )}

        </h1>

      </div>




      <div className="grid gap-5 pt-2 md:grid-cols-3">

        <PodiumCard
          user={top2}
          rank={2}
        />


        <PodiumCard
          user={top1}
          rank={1}
        />


        <PodiumCard
          user={top3}
          rank={3}
        />

      </div>




      <div className="relative">


        <Search
          className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#165B72] dark:text-[#8BB8C6]"
        />


        <input

          value={searchTerm}

          onChange={
            e=>setSearchTerm(
              e.target.value
            )
          }

          placeholder={
            t(
              'Tìm kiếm người dùng...',
              'Search user...'
            )
          }


          className="w-full rounded-full border border-[#165B72]/20 bg-white py-2 pl-10 pr-4 text-sm text-slate-700 outline-none transition-colors placeholder:text-slate-400 focus:ring-2 focus:ring-[#165B72]/30 dark:border-[#3A6676]/40 dark:bg-[#101A2A] dark:text-[#F1F5F9] dark:placeholder:text-[#7C8DA3] dark:focus:ring-[#65B6C6]/35"

        />


      </div>





      <div className="overflow-hidden rounded-xl border border-[#165B72]/20 bg-white shadow-2xs transition-colors dark:border-[#3A6676]/40 dark:bg-[#101A2A]">


        <table className="w-full border-collapse text-sm">


          <thead>

            <tr className="bg-gradient-to-br from-[#D9F2EA] to-[#DDF0F6] text-[11px] font-bold uppercase text-slate-950 dark:from-[#102B2E] dark:to-[#122536] dark:text-[#F1F5F9]">

              <th className="p-4">{t('Hạng', 'Rank')}</th>

              <th className="p-4 text-left">
                {t('Người dùng', 'User')}
              </th>


              <th className="p-4">
                {t('Độ chính xác', 'Accuracy')}
              </th>


              <th className="p-4">
                ⭐
              </th>


            </tr>

          </thead>



          <tbody className="divide-y divide-[#165B72]/10 font-medium text-slate-700 dark:divide-[#3A6676]/25 dark:text-[#D6E0E8]">


          {
            filteredUsers.map(
              (user,index)=>(
              
              <tr
                key={user.id}
                className="transition-colors hover:bg-[#165B72]/5 dark:hover:bg-[#165B72]/12"
              >

                <td className="p-4 text-center font-black text-[#165B72] dark:text-[#65B6C6]">

                  #{index+1}

                </td>


                <td className="p-4">

                  <div className="
                    flex
                    items-center
                    gap-3
                  ">


                    {
                      renderAvatar(
                        user,
                        'w-8 h-8'
                      )
                    }


                    <div>

                      <p className="
                        font-bold
                      ">

                        {user.name}

                      </p>


                      <p className="text-xs text-slate-500 dark:text-[#A8B5C5]">

                        @{user.username}

                      </p>


                    </div>


                  </div>


                </td>


                <td className="
                  p-4
                  text-center
                ">


                  {user.accuracy}%


                </td>


                <td className="p-4 text-center font-black text-emerald-700 dark:text-[#55C39A]">


                  ⭐ {user.successfulSubmissions}


                </td>


              </tr>


              )
            )
          }


          </tbody>


        </table>


      </div>


      </div>
    </div>

  );

};


export default Leaderboard;
